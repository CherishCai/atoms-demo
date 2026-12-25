export default function PageFallback() {
  return (
    <div
      className="flex h-screen items-center justify-center text-sm text-ink-muted"
      role="status"
      aria-live="polite"
    >
      正在加载…
    </div>
  );
}
