import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest('[hidden]') || el.closest('[aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

export interface UseModalFocusOptions {
  /** 弹层是否处于打开状态；仅在 true 时管理焦点。 */
  open: boolean;
  /** 提供时，Esc 键会调用它关闭弹层（非 pending 场景）。 */
  onClose?: () => void;
  /** 是否允许按 Esc 关闭（默认 true）；pending 审批等禁止误关闭时传 false。 */
  closeOnEsc?: boolean;
  /** 打开后优先聚焦的元素；未指定时聚焦容器内首个可聚焦元素。 */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * 弹窗 / 抽屉共用的模态焦点管理：打开时聚焦初始元素，Tab 焦点陷阱，Esc 关闭，
 * 关闭 / 卸载时归还焦点。返回容器 ref（容器需挂载 `ref`，并建议设置 `tabIndex={-1}`）。
 */
export function useModalFocus<T extends HTMLElement = HTMLDivElement>(
  options: UseModalFocusOptions,
): RefObject<T | null> {
  const { open, onClose, closeOnEsc = true, initialFocusRef } = options;
  const containerRef = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  const closeOnEscRef = useRef(closeOnEsc);
  const initialFocusRefRef = useRef(initialFocusRef);

  // 在 effect 中同步最新回调，避免渲染期更新 ref。
  useEffect(() => {
    onCloseRef.current = onClose;
    closeOnEscRef.current = closeOnEsc;
    initialFocusRefRef.current = initialFocusRef;
  }, [onClose, closeOnEsc, initialFocusRef]);

  useEffect(() => {
    if (!open) return;
    const el = containerRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initial = initialFocusRefRef.current?.current ?? focusableIn(el)[0] ?? el;
    initial?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!closeOnEscRef.current || !onCloseRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusableIn(el);
      if (items.length === 0) {
        e.preventDefault();
        el?.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const outside = !(active instanceof Node) || !el?.contains(active);
      if (e.shiftKey && (outside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (outside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (previous && previous.isConnected) previous.focus();
    };
  }, [open]);

  return containerRef;
}
