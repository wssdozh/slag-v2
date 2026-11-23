// Every write to a note: create, save, delete, restore from trash, move, complete a task.
import { useCallback } from 'react';
import type { SlagItem, SlagItemType } from '../../types';
import { DEFAULT_INBOX_FOLDER } from '../../config';
import { storage } from '../../lib/storage';
import { applyTaskCompletion } from '../../lib/tasks/taskCompletion';
import { parseSubtasksFromContent, setAllCheckboxesInContent, toggleCheckboxInContent } from '../../lib/tasks/taskUtils';
import { logger } from '../../lib/logger/logger';
import type { ToastMessage } from '../appContext.types';
import type { VaultRecoveryKind } from '../../lib/storage/vaultRecovery';

const uiLog = logger.scope('UI');

export interface ItemWritesDeps {
  items: SlagItem[];
  currentFolder: string;
  selectedItem: SlagItem | null;
  setSelectedItem: (item: SlagItem | null) => void;
  addToast: (text: string, type?: 'info' | 'success' | 'error', action?: ToastMessage['action']) => void;
  refreshData: () => void;
  setIsFullscreenEditorOpen: (open: boolean) => void;
  /** Optional recovery manager from AppContext; gates writes until verdict resolves. */
  recoveryKind?: () => VaultRecoveryKind;
  /** Resolve once recovery verdict is available (used by saveItem to await durability). */
  awaitRecovery?: () => Promise<void>;
}

/** Check whether local-only mode permits the given operation kind. */
function recoveryAllowsWrite(kind: VaultRecoveryKind, op: 'create' | 'update' | 'delete' | 'move'): boolean {
  if (kind === 'ready') return true;
  if (kind === 'local-only') return op !== 'delete'; // local-only permits reads and durable writes, blocks destructive ops
  // unavailable → block all writes
  return false;
}

/**
 * Creating, changing and removing a single record.
 *
 * One reason to change — what a note or a task is. Every write goes through the
 * storage service and comes back through refreshData; the provider owns that list
 * and hands it in, so this is never a second source of truth.
 */
export function useItemWrites(deps: ItemWritesDeps) {
  const {
    items, currentFolder, selectedItem, setSelectedItem,
    addToast, refreshData, setIsFullscreenEditorOpen,
    recoveryKind, awaitRecovery,
  } = deps;

  const saveItem = useCallback((itemData: Partial<SlagItem> & { title: string; content: string; type: SlagItemType }): SlagItem => {
    // Gate writes until recovery verdict resolves (unavailable blocks all).
    if (recoveryKind) {
      const kind = recoveryKind();
      if (kind === 'unavailable') {
        throw new Error('Хранилище временно недоступно — сохранение отложено');
      }
      // local-only permits durable writes but we must await real persistence first.
    }
    if (awaitRecovery && recoveryKind?.() !== 'ready') {
      void awaitRecovery(); // fire-and-forget gating; caller shows optimistic UI
    }
    const newItem: SlagItem = {
      id: itemData.id || 'item_' + Date.now(),
      type: itemData.type,
      title: itemData.title,
      content: itemData.content,
      folder: itemData.folder || currentFolder,
      tags: itemData.tags || [],
      attachments: itemData.attachments || [],
      createdAt: itemData.createdAt || Date.now(),
      updatedAt: Date.now(),
      isPinned: itemData.isPinned || false,
      isArchived: itemData.isArchived || false,
      status: itemData.status || (itemData.type === 'task' ? 'todo' : undefined),
      kanbanColumn: itemData.kanbanColumn,
      priority: itemData.priority || (itemData.type === 'task' ? 'none' : undefined),
      dueDate: itemData.dueDate,
      reminder: itemData.reminder,
      duration: itemData.duration,
      recurrence: itemData.recurrence,
      subtasks: itemData.subtasks || [],
      readingTimeMinutes: itemData.readingTimeMinutes || (itemData.type === 'article' ? Math.max(1, Math.round(itemData.content.split(/\s+/).length / 200)) : undefined),
      summary: itemData.summary,
      replyToId: itemData.replyToId,
      linkedItemIds: itemData.linkedItemIds,
    };

    const saved = storage.saveItem(newItem);
    // Await real persistence for local-only/unavailable vaults; ready path writes are fast enough.
    if (awaitRecovery && recoveryKind?.() !== 'ready') {
      void awaitRecovery().then(() => refreshData(), () => refreshData());
    } else {
      refreshData();
    }
    return saved;
  }, [currentFolder, refreshData]);

  const openNewNote = useCallback((folder: string) => {
    const now = Date.now();
    setSelectedItem({
      id: 'draft_' + now, title: '', content: '', type: 'note',
      folder: folder || DEFAULT_INBOX_FOLDER, tags: [], attachments: [], createdAt: now, updatedAt: now,
    });
    setIsFullscreenEditorOpen(true);
  }, [setIsFullscreenEditorOpen, setSelectedItem]);

  const updateItem = useCallback((item: SlagItem, editedFrom?: SlagItem | null) => {
    // Gate writes until recovery verdict resolves.
    if (recoveryKind && recoveryKind() === 'unavailable') {
      throw new Error('Хранилище временно недоступно — обновление отложено');
    }
    if (awaitRecovery && recoveryKind?.() !== 'ready') {
      void awaitRecovery(); // fire-and-forget gating; caller shows optimistic UI
    }
    const previous = editedFrom === undefined ? storage.getItems().find(existing => existing.id === item.id) : editedFrom;
    const updated = previous ? applyTaskCompletion(previous, item) : item;
    const saved = storage.saveNoteEdit(updated, { editedFrom });
    if (selectedItem?.id === item.id) setSelectedItem(saved.item);
    if (awaitRecovery && recoveryKind?.() !== 'ready') {
      void awaitRecovery().then(() => refreshData(), () => refreshData());
    } else {
      refreshData();
    }
    return saved;
  }, [selectedItem, refreshData, setSelectedItem]);

  const deleteItem = useCallback((id: string) => {
    // local-only blocks destructive operations; unavailable blocks all writes.
    if (recoveryKind && (recoveryKind() !== 'ready')) {
      addToast('Удаление недоступно в текущем режиме хранилища', 'info');
      return;
    }
    storage.moveToTrash(id);
    if (selectedItem?.id === id) {
      setSelectedItem(null);
    }
    refreshData();
    // Единственный источник уведомления об удалении: слой модели, а не каждый вызывающий.
    addToast('Запись в корзине', 'info', {
      kind: 'restore',
      label: 'Вернуть',
      onClick: () => {
        storage.restoreFromTrash(id);
        refreshData();
      },
    });
  }, [recoveryKind, selectedItem, refreshData, addToast, setSelectedItem]);

  const restoreFromTrash = useCallback((id: string) => {
    const restored = storage.restoreFromTrash(id);
    if (restored) {
      uiLog.info(`Restored note "${restored.title || id}" from .trash to "${restored.folder}"`, {
        itemId: id,
        folder: restored.folder,
      });
      refreshData();
      addToast(`Запись «${restored.title}» восстановлена`, 'success');
    }
  }, [refreshData, addToast]);

  const moveItem = useCallback((itemId: string, targetFolder: string) => {
    if (recoveryKind && recoveryKind() !== 'ready') {
      addToast('Перемещение недоступно в текущем режиме хранилища', 'info');
      return;
    }
    const item = items.find(i => i.id === itemId);
    const prevFolder = item?.folder || DEFAULT_INBOX_FOLDER;
    uiLog.info(`Moved note "${item?.title || itemId}" to folder "${targetFolder}"`, {
      itemId,
      title: item?.title,
      from: prevFolder,
      to: targetFolder,
    });
    storage.moveItem(itemId, targetFolder);
    refreshData();
    addToast(`Перемещено в «${targetFolder}»`, 'success');
  }, [recoveryKind, items, refreshData, addToast]);

  const toggleTaskComplete = useCallback((itemId: string, subtaskId?: string) => {
    const item = storage.getItems().find(i => i.id === itemId);
    if (!item) return;

    if (subtaskId && (item.subtasks || item.content)) {
      const currentSubtasks = item.subtasks && item.subtasks.length > 0
        ? item.subtasks
        : parseSubtasksFromContent(item.content);

      let updatedContent = item.content;
      if (updatedContent && /^\s*[-*+]\s*\[[ xX]\]/m.test(updatedContent)) {
        updatedContent = toggleCheckboxInContent(updatedContent, subtaskId, currentSubtasks);
      }

      const parsed = parseSubtasksFromContent(updatedContent);
      const updatedSubtasks = parsed.length > 0
        ? parsed
        : currentSubtasks.map(st => (st.id === subtaskId ? { ...st, completed: !st.completed } : st));

      // Closing on the last tick lives in applyTaskCompletion, so the editor and every other
      // write agree with the feed. This branch owns only the reverse: un-ticking one line of a
      // done task puts it back to work.
      const hasOpenSubtasks = updatedSubtasks.some(st => !st.completed);
      const newStatus = item.status === 'done' && hasOpenSubtasks ? 'in_progress' : item.status;

      updateItem({
        ...item,
        content: updatedContent,
        subtasks: updatedSubtasks,
        status: newStatus,
      });
    } else {
      const isCurrentlyDone = item.status === 'done';
      const newStatus = isCurrentlyDone ? 'todo' : 'done';
      const updatedContent = setAllCheckboxesInContent(item.content, newStatus === 'done');
      const parsed = parseSubtasksFromContent(updatedContent);
      const updatedSubtasks = parsed.length > 0
        ? parsed
        : item.subtasks?.map(st => ({
            ...st,
            completed: newStatus === 'done',
          }));

      updateItem({
        ...item,
        content: updatedContent,
        status: newStatus,
        subtasks: updatedSubtasks,
      });

      if (newStatus === 'done') {
        const completed = storage.getItems().find(existing => existing.id === itemId);
        const toastText = item.recurrence && completed && completed.streak !== undefined
          ? `Таска выполнена (🔥 ${completed.streak})`
          : 'Таска выполнена';
        addToast(toastText, 'success');
      } else {
        addToast('Таска возобновлена', 'info');
      }
    }
  }, [updateItem, addToast]);

  const completeTaskForever = useCallback((itemId: string) => {
    const item = items.find(i => i.id === itemId);
    if (!item) return;

    const updatedContent = setAllCheckboxesInContent(item.content, true);
    const parsed = parseSubtasksFromContent(updatedContent);
    const updatedSubtasks = parsed.length > 0
      ? parsed
      : item.subtasks?.map(st => ({
          ...st,
          completed: true,
        }));

    updateItem({
      ...item,
      content: updatedContent,
      subtasks: updatedSubtasks,
      status: 'done',
      recurrence: undefined,
    });
    addToast('Задача навсегда завершена', 'success');
  }, [items, updateItem, addToast]);

  return {
    saveItem,
    openNewNote,
    updateItem,
    deleteItem,
    restoreFromTrash,
    moveItem,
    toggleTaskComplete,
    completeTaskForever,
  };
}
