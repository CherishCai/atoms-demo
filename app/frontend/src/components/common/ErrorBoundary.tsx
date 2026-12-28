import { Component, Fragment, createRef, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  /** 每次重置递增并作为子树 key，确保错误组件状态被真正重建。 */
  resetKey: number;
}

/** 路由级错误边界：渲染异常时展示可恢复的提示页，避免整页白屏。 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, resetKey: 0 };
  private rootRef = createRef<HTMLDivElement>();

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('页面渲染出现异常', error, info.componentStack);
  }

  componentDidMount() {
    if (this.state.error) this.rootRef.current?.focus();
  }

  componentDidUpdate() {
    if (this.state.error) this.rootRef.current?.focus();
  }

  private reset = () => {
    this.setState((state) => ({ error: null, resetKey: state.resetKey + 1 }));
  };

  private reload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.error) {
      return <Fragment key={this.state.resetKey}>{this.props.children}</Fragment>;
    }
    return (
      <div
        ref={this.rootRef}
        role="alert"
        tabIndex={-1}
        className="flex min-h-screen items-center justify-center bg-canvas px-6 outline-hidden"
      >
        <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 text-center">
          <h1 className="text-lg font-semibold text-ink">页面渲染出现异常</h1>
          <p className="mt-2 break-words text-sm text-ink-muted">
            {this.state.error.message || '发生了未知错误，你可以尝试重置界面或重新加载页面。'}
          </p>
          <div className="mt-5 flex justify-center gap-3">
            <button
              type="button"
              onClick={this.reset}
              className="h-9 rounded-lg border border-line bg-surface px-4 text-sm font-medium text-ink"
            >
              重置界面
            </button>
            <button
              type="button"
              onClick={this.reload}
              className="h-9 rounded-lg bg-brand px-4 text-sm font-semibold text-white"
            >
              重新加载
            </button>
          </div>
        </div>
      </div>
    );
  }
}
