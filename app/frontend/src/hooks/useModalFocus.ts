import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

export function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest('[hidden]') || el.closest('[aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

interface ModalStackEntry {
  token: object;
  /** 打开该弹层前记录的触发元素（关闭全部弹层后归还焦点）。 */
  trigger: HTMLElement | null;
  /** 弹层容器（用于在新栈顶恢复焦点时查找可聚焦项）。 */
  container: HTMLElement | null;
  /** 弹层打开时的默认焦点目标。 */
  initialFocus: HTMLElement | null;
}

/** 当前已打开的模态弹层栈（后打开的在栈顶，仅栈顶响应 Esc / Tab）。 */
const modalStack: ModalStackEntry[] = [];

/** 为新栈顶解析恢复焦点目标：优先其初始焦点，其次容器内首个可聚焦项，最后容器 / 触发元素。 */
function focusTargetFor(entry: ModalStackEntry): HTMLElement | null {
  if (entry.initialFocus?.isConnected) return entry.initialFocus;
  const items = focusableIn(entry.container);
  if (items.length > 0) return items[0];
  if (entry.container?.isConnected) return entry.container;
  return entry.trigger?.isConnected ? entry.trigger : null;
}

/** 当前是否存在由 useModalFocus 管理的模态弹层（供背景键盘监听避让）。 */
export function hasActiveModal(): boolean {
  return modalStack.length > 0;
}

export interface UseModalFocusOptions {
  /** 弹层是否处于打开状态；仅在 true 时管理焦点。 */
  open: boolean;
  /** 提供时，Esc 键会调用它关闭弹层（非 pending 场景）。 */
  onClose?: () => void;
  /** 是否允许按 Esc 关闭（默认 true）；pending 审批等禁止误关闭时传 false。 */
  closeOnEsc?: boolean;
  /** Esc 是否阻止同一 target 上的其它监听（例如全屏代码面板与底部停靠区同时监听 Esc）。 */
  stopEscImmediatePropagation?: boolean;
  /** 打开后优先聚焦的元素；未指定时聚焦容器内首个可聚焦元素。 */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * 打开时若焦点已在容器内部则保持不动（例如全屏终端由输入框自行聚焦），
   * 避免父级弹层的初始化聚焦覆盖子组件已声明的初始焦点。
   */
  keepExistingFocus?: boolean;
  /** 显式指定关闭后归还焦点的元素（例如打开前由点击事件记录的触发器）。 */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * 弹窗 / 抽屉共用的模态焦点管理：打开时聚焦初始元素，Tab 焦点陷阱，Esc 关闭，
 * 关闭 / 卸载时归还焦点。返回容器 ref（容器需挂载 `ref`，并建议设置 `tabIndex={-1}`）。
 */
export function useModalFocus<T extends HTMLElement = HTMLDivElement>(
  options: UseModalFocusOptions,
): RefObject<T | null> {
  const {
    open,
    onClose,
    closeOnEsc = true,
    stopEscImmediatePropagation = false,
    initialFocusRef,
    keepExistingFocus = false,
    returnFocusRef,
  } = options;
  const containerRef = useRef<T | null>(null);
  /** 本弹层在打开栈中的唯一标识。 */
  const stackTokenRef = useRef<object | null>(null);
  const onCloseRef = useRef(onClose);
  const closeOnEscRef = useRef(closeOnEsc);
  const stopEscImmediatePropagationRef = useRef(stopEscImmediatePropagation);
  const initialFocusRefRef = useRef(initialFocusRef);
  const keepExistingFocusRef = useRef(keepExistingFocus);
  const returnFocusRefRef = useRef(returnFocusRef);

  // 在 effect 中同步最新回调，避免渲染期更新 ref。
  useEffect(() => {
    onCloseRef.current = onClose;
    closeOnEscRef.current = closeOnEsc;
    stopEscImmediatePropagationRef.current = stopEscImmediatePropagation;
    initialFocusRefRef.current = initialFocusRef;
    keepExistingFocusRef.current = keepExistingFocus;
    returnFocusRefRef.current = returnFocusRef;
  }, [
    onClose,
    closeOnEsc,
    stopEscImmediatePropagation,
    initialFocusRef,
    keepExistingFocus,
    returnFocusRef,
  ]);

  useEffect(() => {
    if (!open) return;
    const el = containerRef.current;
    const token = (stackTokenRef.current ??= {});
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previous = returnFocusRefRef.current?.current ?? activeElement;
    const activeInside = activeElement !== null && el !== null && el.contains(activeElement);
    let initial: HTMLElement | null = null;
    if (!(keepExistingFocusRef.current && activeInside)) {
      initial = initialFocusRefRef.current?.current ?? focusableIn(el)[0] ?? el;
      initial?.focus();
    }
    modalStack.push({ token, trigger: previous, container: el, initialFocus: initial });
    const onKey = (e: KeyboardEvent) => {
      // 过滤 IME 组合期间的按键，避免输入法取消候选时误关闭弹层。
      if (e.isComposing || e.keyCode === 229) return;
      // 多层弹层叠加时仅最上层响应 Esc / Tab，避免一次 Esc 同时关闭多个弹层。
      if (modalStack[modalStack.length - 1]?.token !== token) return;
      if (e.key === 'Escape') {
        // 栈顶弹层始终消费 Esc：即使禁止关闭（如 pending 审批），也不让背景抽屉 / 全屏终端误响应。
        e.preventDefault();
        const closable = closeOnEscRef.current && Boolean(onCloseRef.current);
        if (stopEscImmediatePropagationRef.current || !closable) e.stopImmediatePropagation();
        else e.stopPropagation();
        if (closable) onCloseRef.current?.();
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
      // 焦点可能停在容器自身（tabIndex=-1）而非某个可聚焦子项：
      // 容器自身既不是首项也不是尾项，必须同时纳入首尾回绕，否则 Shift+Tab 会逃到背景。
      const onContainer = active === el;
      if (e.shiftKey && (outside || onContainer || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (outside || onContainer || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      let index = -1;
      for (let i = modalStack.length - 1; i >= 0; i -= 1) {
        if (modalStack[i]?.token === token) {
          index = i;
          break;
        }
      }
      const wasTopmost = index >= 0 && index === modalStack.length - 1;
      const removed = index >= 0 ? modalStack.splice(index, 1)[0] : null;
      // 下层弹层先关闭时，把上层记录在其容器内的触发元素上移到下层自己的触发器，
      // 确保上层随后关闭仍能归还到最近仍存活的触发元素。
      if (removed) {
        for (const entry of modalStack) {
          if (
            entry.trigger &&
            (entry.trigger === removed.container || removed.container?.contains(entry.trigger))
          ) {
            entry.trigger = removed.trigger;
          }
        }
      }
      // 仅处理栈顶弹层关闭：关闭下层 / 旧弹层不得抢走栈顶焦点。
      if (wasTopmost) {
        const nextTop = modalStack[modalStack.length - 1];
        if (nextTop) {
          // 栈中仍有下层弹层：把焦点交还新栈顶的默认焦点 / 可聚焦项，避免焦点落回 body。
          focusTargetFor(nextTop)?.focus();
        } else if (removed?.trigger?.isConnected) {
          removed.trigger.focus();
        }
      }
      if (returnFocusRefRef.current) returnFocusRefRef.current.current = null;
    };
  }, [open]);

  return containerRef;
}
