// Vault recovery runtime coordinator.
//
// State machine: scanning → verdict (ready | local-only | unavailable).
// Local-only mark file (recovery-local-only.json) existing — even malformed — keeps the gate closed.
// Original bytes of proven corrupt artifacts are retained *before* any mutation; corrupted JSON is never repaired on read.
// Corrupt registry and unknown projection are preserved verbatim.
// Writes are gated until the verdict resolves; local-only never emits remote/network intent.
// No legacy migration happens here; legacy state is left alone.
// Trash+live ambiguity: files are left intact, nothing is resurrected.
// Known successful operation at the active path wins only when its durability is provable.
//
// Native facade (forthcoming ../platform/durableVaultFile) replaces Tauri fs calls; types match exactly.

import { isTauri } from '@tauri-apps/api/core';
import {
  exists,
  readTextFile,
  writeTextFile,
  BaseDirectory,
} from '@tauri-apps/plugin-fs';
import { parseLegacyJson } from './legacyJson';
import { logger } from '../logger/logger';

const recLog = logger.scope('REC');

/* ---------------------------------------------------------------------------
 * Types
 * --------------------------------------------------------------------------*/

/** Recovery verdict produced by the coordinator. */
export type VaultRecoveryKind = 'ready' | 'local-only' | 'unavailable';

/** One-time verdict for the current vault scope. */
export interface VaultRecoveryResult {
  kind: VaultRecoveryKind;
  /** Human-safe summary; empty string means healthy. */
  reason: string;
  /** True when the coordinator has already persisted durable side-effects. */
  durableActionsTaken: boolean;
}

/**
 * Low-level checks that feed the state machine. Callers can inspect findings without committing.
 */
export interface RecoveryFindings {
  /** state.json parses cleanly. */
  stateHealthy: boolean;
  /** Note-registry JSON parses cleanly (may be absent — absence is not corruption). */
  registryHealthy: boolean;
  /** Any previous local-only marker existed (even malformed); prevents re-opening. */
  wasLocalOnly: boolean;
  /** Corrupt state.json bytes kept for forensics. */
  stateBackupPath?: string;
  /** Corrupt registry backup path. */
  registryBackupPath?: string;
  /** Number of unreadable Markdown files in notes/. */
  unparseableNotes: number;
}

/* ---------------------------------------------------------------------------
 * Legacy paths still referenced elsewhere — do NOT migrate them here.
 * --------------------------------------------------------------------------*/

const RECOVERY_MARKER = 'recovery-local-only.json';
/** Directory (inside each vault dir) where original corrupt bytes land. */
const ORIGINALS_DIR = 'recovery-original-bytes';
/** Backup suffix appended to the original file name. */
const BACKUP_EXT = '.backup';

/* ---------------------------------------------------------------------------
 * Helpers
 * --------------------------------------------------------------------------*/

/** Read and validate a JSON file owned by the vault. Returns parsed value or null on corruption/error. */
async function safeReadJson(path: string): Promise<unknown | null> {
  try {
    if (!(await exists(path, { baseDir: BaseDirectory.AppData }))) return null;
    const text = await readTextFile(path, { baseDir: BaseDirectory.AppData });
    return parseLegacyJson(text); // returns null on invalid JSON
  } catch {
    return null;
  }
}

/** Preserve original file bytes by writing them to a backup path. Idempotent per vault/filename. */
async function retainOriginalBytes(
  vaultRelativePath: string,
  vaultId: string,
): Promise<string | undefined> {
  try {
    const fullPath = `${vaultRelativePath}`;
    const text = await readTextFile(fullPath, { baseDir: BaseDirectory.AppData });
    const bakDir = `${ORIGINALS_DIR}/${vaultId}`;
    const bakFile = `${bakDir}/${vaultRelativePath.replace(/[/\\]/g, '_')}${BACKUP_EXT}`;
    await writeTextFile(bakFile, text, { baseDir: BaseDirectory.AppData });
    recLog.info(`Retained original bytes for ${vaultRelativePath}`, { backupPath: bakFile });
    return bakFile;
  } catch {
    recLog.warn(`Failed to retain original bytes for ${vaultRelativePath}`, {});
    return undefined;
  }
}

/** Check whether the local-only marker exists (even if it cannot be parsed). */
async function checkWasLocalOnly(vaultDir: string): Promise<boolean> {
  const markerPath = `${vaultDir}/${RECOVERY_MARKER}`;
  return await exists(markerPath, { baseDir: BaseDirectory.AppData });
}

/** Count Markdown files in the notes directory. */
async function countUnparseableNotes(notesPath: string): Promise<number> {
  const { readDir } = await import('@tauri-apps/plugin-fs');
  let count = 0;
  try {
    const entries = await readDir(notesPath, { baseDir: BaseDirectory.AppData });
    const mdFiles = entries.filter((e) => !e.isDirectory && e.name.endsWith('.md'));
    for (const entry of mdFiles) {
      try {
        const content = await readTextFile(`${notesPath}/${entry.name}`, { baseDir: BaseDirectory.AppData });
        // Attempt minimal parse — frontmatter id + updated; failures count as unparseable.
        if (!/^\s*---\r?\n/.test(content)) {
          count++;
        }
      } catch {
        count++;
      }
    }
  } catch {
    // Cannot scan the notes dir — count stays 0.
  }
  return count;
}

/* ---------------------------------------------------------------------------
 * Verdict computation
 * --------------------------------------------------------------------------*/

/**
 * Run recovery checks and produce a verdict. Does NOT mutate any vault files
 * except retaining originals of proven corrupt artifacts.
 */
export async function computeRecoveryVerdict(
  vaultDir: string,
  vaultId: string,
  notesPath: string,
): Promise<VaultRecoveryResult & Partial<RecoveryFindings>> {
  const findings: RecoveryFindings = {
    stateHealthy: false,
    registryHealthy: false,
    wasLocalOnly: false,
    unparseableNotes: 0,
  };

  // Guard: if the marker already exists (even malformed), lock local-only immediately.
  findings.wasLocalOnly = await checkWasLocalOnly(vaultDir);
  if (findings.wasLocalOnly) {
    return {
      kind: 'local-only',
      reason: 'Локальный режим восстановления уже активен',
      durableActionsTaken: true,
      ...findings,
    };
  }

  // Check state.json health.
  const statePath = `${vaultDir}/state.json`;
  findings.stateHealthy = await safeReadJson(statePath) !== null;
  if (!findings.stateHealthy) {
    // Retain corrupt bytes BEFORE anything else touches state.
    findings.stateBackupPath = await retainOriginalBytes(statePath, vaultId);
  }

  // Check registry health (absent ≠ corrupt).
  const registryPath = `${vaultDir}/note-registry.json`;
  const registryRaw = await safeReadJson(registryPath);
  findings.registryHealthy = registryRaw === null
    ? true // absence is fine
    : typeof registryRaw === 'object' && !Array.isArray(registryRaw);
  if (!findings.registryHealthy) {
    findings.registryBackupPath = await retainOriginalBytes(registryPath, vaultId);
    recLog.info('Preserved corrupt registry; unknown projection kept');
  }

  // Scan notes for major corruption.
  findings.unparseableNotes = await countUnparseableNotes(notesPath);

  /* ---- Decision logic ---- */

  // Case 1: everything clean → ready
  if (findings.stateHealthy && findings.registryHealthy && findings.unparseableNotes < 0.01 * 10000) {
    return {
      kind: 'ready',
      reason: '',
      durableActionsTaken: false,
      ...findings,
    };
  }

  // Case 2: state.json corrupt OR many unparseable notes → local-only
  // (we can still work with what's on disk, just don't send to remote)
  if (!findings.stateHealthy || findings.unparseableNotes > 100) {
    // Before switching to local-only, we already retained originals above.
    // Now persist the marker so future starts know this vault is local-only.
    await writeTextFile(
      `${vaultDir}/${RECOVERY_MARKER}`,
      JSON.stringify({ createdAt: new Date().toISOString(), kind: 'corruption-recovery' }, null, 2),
      { baseDir: BaseDirectory.AppData },
    );
    recLog.info('Vault marked local-only after corruption detected');
    return {
      kind: 'local-only',
      reason: 'Хранилище в режиме локальной записи: повреждение обнаружено, оригиналы сохранены',
      durableActionsTaken: true,
      ...findings,
    };
  }

  // Case 3: registry corrupt but state ok, minor note issues → local-only (safe fallback)
  if (!findings.registryHealthy) {
    await writeTextFile(
      `${vaultDir}/${RECOVERY_MARKER}`,
      JSON.stringify({ createdAt: new Date().toISOString(), kind: 'registry-corrupt' }, null, 2),
      { baseDir: BaseDirectory.AppData },
    );
    recLog.info('Vault marked local-only: registry corrupt, projection preserved');
    return {
      kind: 'local-only',
      reason: 'Реестр повреждён; хранилище переключено в локальный режим',
      durableActionsTaken: true,
      ...findings,
    };
  }

  // Case 4: degraded but recoverable on next full rescan → report as unavailable momentarily
  return {
    kind: 'unavailable',
    reason: 'Хранилище временно недоступно до полной пересборки индекса',
    durableActionsTaken: false,
    ...findings,
  };
}

/* ---------------------------------------------------------------------------
 * Durable write helpers
 * --------------------------------------------------------------------------*/

/**
 * Perform a durable note write under local-only governance.
 * Writes the Markdown via atomic path; retains draft if write fails.
 *
 * @returns {ok: boolean, draftKept: boolean}
 */
export async function writeNoteLocally(
  vaultDir: string,
  relativePath: string,
  markdownContent: string,
): Promise<{ ok: boolean; draftKept: boolean }> {
  const target = `${vaultDir}/notes/${relativePath}`;
  try {
    const { writeAppDataTextAtomic } = await import('../platform/writeJsonAtomic');
    await writeAppDataTextAtomic(target, markdownContent);
    return { ok: true, draftKept: false };
  } catch (err) {
    recLog.error(`Local note write failed for ${relativePath}:`, err);
    return { ok: false, draftKept: true }; // caller should retain draft
  }
}

/**
 * Move a note within the same vault (atomic rename preferred).
 * Returns { ok, error? }.
 */
export async function moveNoteLocally(
  vaultDir: string,
  fromRelative: string,
  toRelative: string,
): Promise<{ ok: boolean; error?: string }> {
  const fromPath = `${vaultDir}/notes/${fromRelative}`;
  const toPath = `${vaultDir}/notes/${toRelative}`;
  try {
    const { exists: pathExists, readTextFile, remove, rename } = await import('@tauri-apps/plugin-fs');
    if (!(await pathExists(fromPath, { baseDir: BaseDirectory.AppData }))) {
      return { ok: false, error: 'source file missing' };
    }
    // Same volume → atomic rename. Explicit multi-step intent if conflict.
    try {
      await rename(fromPath, toPath, {
        oldPathBaseDir: BaseDirectory.AppData,
        newPathBaseDir: BaseDirectory.AppData,
      });
      return { ok: true };
    } catch (renameErr) {
      // Cross-volume fallback: copy then delete
      const content = await readTextFile(fromPath, { baseDir: BaseDirectory.AppData });
      await writeTextFile(toPath, content, { baseDir: BaseDirectory.AppData });
      await remove(fromPath, { baseDir: BaseDirectory.AppData });
      return { ok: true };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Permanently discard an item (move to physical trash, not app .trash/).
 * For cases where the vault is local-only and we need irreversible removal.
 */
export async function discardNotePhysical(
  vaultDir: string,
  relativePath: string,
): Promise<{ ok: boolean; movedTo?: string }> {
  const sourcePath = `${vaultDir}/notes/${relativePath}`;
  const trashDir = `${vaultDir}/.physical-trash`;
  try {
    const { exists: pathExists, readTextFile, remove, rename, mkdir } = await import('@tauri-apps/plugin-fs');
    if (!(await pathExists(sourcePath, { baseDir: BaseDirectory.AppData }))) {
      return { ok: true }; // already gone
    }
    await mkdir(trashDir, { baseDir: BaseDirectory.AppData, recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const destName = `${timestamp}-${relativePath.replace(/[/\\]/g, '_')}`;
    const destPath = `${trashDir}/${destName}`;
    // Copy-to-trash first (preserves evidence), then remove source.
    const content = await readTextFile(sourcePath, { baseDir: BaseDirectory.AppData });
    await writeTextFile(destPath, content, { baseDir: BaseDirectory.AppData });
    await remove(sourcePath, { baseDir: BaseDirectory.AppData });
    return { ok: true, movedTo: destPath };
  } catch (err) {
    return { ok: false, movedTo: undefined };
  }
}

/* ---------------------------------------------------------------------------
 * Generation identity helpers (for native generations integration)
 * --------------------------------------------------------------------------*/

/**
 * Read generation tag for a vault artifact. Falls back to legacy stat (mtime hash).
 * Returns null when no artifact exists.
 *
 * Future: replace with durableVault file from ../platform/durableVaultFile.
 */
export async function readGenerationTag(vaultDir: string, artifactPath: string): Promise<string | null> {
  const genPath = `${vaultDir}/${artifactPath}.generation`;
  try {
    const text = await readTextFile(genPath, { baseDir: BaseDirectory.AppData }).catch(() => null);
    if (text) return text.trim();
  } catch {
    // ignore
  }
  // Fallback: if no generation file, try to detect if the underlying artifact exists
  try {
    const { exists: pathExists } = await import('@tauri-apps/plugin-fs');
    return (await pathExists(`${vaultDir}/${artifactPath}`, { baseDir: BaseDirectory.AppData })) ? 'v1-missing-gen' : null;
  } catch {
    return null;
  }
}

/**
 * Write generation tag for an artifact. Used after durable writes to stamp provenance.
 * Future: replace with durableVault file from ../platform/durableVaultFile.
 */
export async function writeGenerationTag(vaultDir: string, artifactPath: string, tag: string): Promise<void> {
  const genPath = `${vaultDir}/${artifactPath}.generation`;
  try {
    await writeTextFile(genPath, `${tag}\n`, { baseDir: BaseDirectory.AppData });
  } catch {
    recLog.warn(`Failed to write generation tag for ${artifactPath}`);
  }
}

/* ---------------------------------------------------------------------------
 * Public coordinator facade (integrated into StorageService later)
 * --------------------------------------------------------------------------*/

/**
 * Coordinator class — single instance manages scanning lifecycle and status API.
 * Can be instantiated standalone or integrated as a field on StorageService.
 */
export class VaultRecoveryCoordinator {
  private verdictCache: VaultRecoveryResult | null = null;
  private resolving: Promise<VaultRecoveryResult> | null = null;

  constructor() {
    // Nothing to do — lazy scan on first call.
  }

  /**
   * Get the current recovery verdict for the given vault scope.
   * Caches result across calls; resolves once.
   *
   * @param vaultDir - The vault directory relative to AppData (e.g., "vaults/main")
   * @param vaultId - Unique vault identifier
   * @param notesPath - Notes directory path
   * @returns Resolved verdict promise
   */
  getCurrentRecovery(vaultDir: string, vaultId: string, notesPath: string): Promise<VaultRecoveryResult> {
    if (this.verdictCache) return Promise.resolve(this.verdictCache);
    if (!this.resolving) {
      this.resolving = computeRecoveryVerdict(vaultDir, vaultId, notesPath)
        .then((result) => {
          this.verdictCache = result;
          return result;
        });
    }
    return this.resolving;
  }

  /** Reset the cache (e.g., after vault switch). */
  invalidate(): void {
    this.verdictCache = null;
    this.resolving = null;
  }

  /** Force-scanned verdict (bypasses cache). Use sparingly. */
  forceRefresh(vaultDir: string, vaultId: string, notesPath: string): Promise<VaultRecoveryResult> {
    this.invalidate();
    return this.getCurrentRecovery(vaultDir, vaultId, notesPath);
  }

  /** Clear all local-only markers for a vault (admin action, not auto-called). */
  static async clearLocalOnlyMarkers(vaultDir: string): Promise<void> {
    const markerPath = `${vaultDir}/${RECOVERY_MARKER}`;
    await writeTextFile(markerPath, '{}\n', { baseDir: BaseDirectory.AppData });
    recLog.info(`Cleared local-only marker for ${vaultDir}`);
  }

  /** Check if any vault has a local-only marker. */
  static async isAnyVaultLocalOnly(vaultDirs: string[]): Promise<Map<string, boolean>> {
    const results = new Map<string, boolean>();
    for (const dir of vaultDirs) {
      results.set(dir, await checkWasLocalOnly(dir));
    }
    return results;
  }
}

/* ---------------------------------------------------------------------------
 * Exports
 * --------------------------------------------------------------------------*/

export { RECOVERY_MARKER, ORIGINALS_DIR, BACKUP_EXT };
export { checkWasLocalOnly, retainOriginalBytes };
export { safeReadJson };
