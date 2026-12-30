/** 键盘事件中与 Cmd/Ctrl+K 判定相关的字段（DOM KeyboardEvent 结构兼容）。 */
export interface PaletteShortcutLike {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}

/**
 * 是否为 Cmd/Ctrl+K 命令面板快捷键：排除 Alt / Shift 组合、IME 组合输入与长按重复。
 * 打开 / 关闭命令面板、以及全局监听统一复用该校验。
 */
export function isPaletteShortcut(event: PaletteShortcutLike): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  if (event.key.toLowerCase() !== 'k') return false;
  if (event.isComposing || event.keyCode === 229 || event.repeat) return false;
  return true;
}
