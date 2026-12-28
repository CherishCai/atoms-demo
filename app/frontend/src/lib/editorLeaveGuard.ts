/**
 * 编辑器未保存草稿的站内离开守卫：CodePanel 在 dirty 时注册确认回调，
 * 侧栏会话切换、返回首页等命令式导航在跳转前调用 `confirmEditorLeave()`。
 */
let activeGuard: (() => boolean) | null = null;

export function setEditorLeaveGuard(guard: () => boolean): () => void {
  activeGuard = guard;
  return () => {
    if (activeGuard === guard) activeGuard = null;
  };
}

export function confirmEditorLeave(): boolean {
  return activeGuard ? activeGuard() : true;
}
