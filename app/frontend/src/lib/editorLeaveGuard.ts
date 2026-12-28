/**
 * 编辑器未保存草稿的站内离开守卫：CodePanel 在 dirty 时注册确认回调，
 * 侧栏会话切换、返回首页等命令式导航在跳转前调用 `confirmEditorLeave()`。
 */
let activeGuard: (() => boolean) | null = null;
let activeDraft = false;

/** 记录当前代码面板是否存在未保存草稿（供快照恢复等强操作提前阻止 / 确认）。 */
export function setEditorDraftState(dirty: boolean): () => void {
  activeDraft = dirty;
  return () => {
    activeDraft = false;
  };
}

/** 当前代码面板是否有未保存草稿。 */
export function hasEditorUnsavedDraft(): boolean {
  return activeDraft;
}

export function setEditorLeaveGuard(guard: () => boolean): () => void {
  activeGuard = guard;
  return () => {
    if (activeGuard === guard) activeGuard = null;
  };
}

export function confirmEditorLeave(): boolean {
  return activeGuard ? activeGuard() : true;
}
