import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';

let shouldThrow = true;

function RecoverableThrower() {
  if (shouldThrow) throw new Error('渲染炸了');
  return <div>恢复正常</div>;
}

function AlwaysThrower(): never {
  throw new Error('持续错误');
}

describe('ErrorBoundary', () => {
  it('shows a focused fallback and recovers when the render error is gone', () => {
    shouldThrow = true;
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <ErrorBoundary>
        <RecoverableThrower />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(screen.getByRole('heading', { name: '页面渲染出现异常' })).toBeInTheDocument();
    expect(screen.getByText('渲染炸了')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新加载' })).toBeInTheDocument();
    expect(document.activeElement).toBe(alert);

    // 错误条件消失后点击「重置界面」应真正恢复子组件渲染。
    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: '重置界面' }));
    expect(screen.getByText('恢复正常')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '页面渲染出现异常' })).not.toBeInTheDocument();
    consoleSpy.mockRestore();
  });

  it('keeps showing the fallback when the render error persists', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <ErrorBoundary>
        <AlwaysThrower />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('heading', { name: '页面渲染出现异常' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重置界面' }));
    expect(screen.getByRole('heading', { name: '页面渲染出现异常' })).toBeInTheDocument();
    consoleSpy.mockRestore();
  });
});
