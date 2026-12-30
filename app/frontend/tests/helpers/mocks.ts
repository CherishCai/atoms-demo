type ToastMethod = 'success' | 'error' | 'info' | 'warning' | 'message' | 'loading' | 'dismiss' | 'custom';

const TOAST_METHODS: readonly ToastMethod[] = [
  'success',
  'error',
  'info',
  'warning',
  'message',
  'loading',
  'dismiss',
  'custom',
];

/** Module mock shape for `@/components/ui/sonner`, paired with a `vi.hoisted` toast spy. */
export function sonnerMock<T>(toast: T) {
  const callable = toast as unknown as Record<string, unknown>;
  if (typeof toast === 'function') {
    for (const method of TOAST_METHODS) {
      if (typeof callable[method] !== 'function') {
        callable[method] = (...args: unknown[]) =>
          (toast as unknown as (...inner: unknown[]) => unknown)(...args);
      }
    }
  }
  return {
    toast,
    Toaster: () => null,
  };
}
