# Vault Recovery Testing Plan

**Goal**: Test auto-recovery of SLAG without recovery UI.
**Environment**: 106 valid Markdown notes + state.json (all zeros), persisted across restarts.
**No network sends**. Isolated Windows desktop (Tauri).

## Test Scenarios

### 1. Mock Storage Layer (Playwright)
- Replace disk adapters in `test/support/stub.ts` or Vitest/Vite config.
- Validate zero-state JSON round-trip through Orama index.
- Verify journal replay from empty state produces correct backlog.
- **Path**: `e2e/support/stub*.ts`, `vite.config.mts` aliases, `playwright.config.ts`.

### 2. Process Kill (SIGKILL/SIGHUP simulation via Playwright)
- Launch Tauri app → inject JS → kill process mid-write (journal append).
- Restart app → confirm journal detects unflushed writes → replays them.
- This is NOT power-loss: OS still tracks file handles; partial writes may be truncated but metadata stays consistent.

### 3. Power Loss (File-level corruption)
- Use Windows `fsutil` / handle API to lock files during write, then "power cut" (process kill + volatile memory discard simulation).
- Corrupt one `.md` frontmatter or `state.json` partially.
- Verify integrity scans detect mismatch and repair from manifest.
- **Different from #2**: underlying FS may have torn writes; inode/metadata may be inconsistent.

### 4. Rust Fault Injection (`src-tauri/`)
- Look for any `#[cfg(test)]` blocks simulating disk failure.
- Check if `panic!()` on specific paths can force crash mid-operation.
- If none exist, this is GAPS — recommend adding `std::env::set_var("SLAG_FAIL_ON", "true")` guard in storage layer.

### 5. Cold Start Measurement
- Delete `node_modules/.cache` / Vite cache, measure first load time after full kill.
- Confirm that zero-state `state.json` loads without relay connection.
- **Path**: `src/lib/vault/integrity/manifest.ts`, `src/lib/storage/stateStore.ts`.

## Files to Read

```
e2e/support/*.ts          — Playwright fixtures, stubs
playwright.config.ts      — Worker/timeout config
src/lib/storage/          — vault registry, note reads/writes
src/lib/vault/integrity/  — manifest, scanner, repair scripts
src/lib/sync/journal.ts   — intent log, replay logic
scripts/vault-doctor.mjs  — standalone integrity check
```

## Minimum Scenario Set

1. Load zero-state → verify clean index
2. Create note → kill → recover → verify idempotent merge
3. Power loss mid-create → recovery sees torn write → repairs
4. Concurrent edits (simulated) → CAS conflict resolution works
5. Manifest scan post-crash → rebuilds index from scratch
