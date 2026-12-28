import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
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


  it('remounts the subtree on reset so state-driven errors do not reappear immediately', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let instanceCount = 0;
    function StatefulThrower() {
      instanceCount += 1;
      const [boom, setBoom] = useState(false);
      if (boom) throw new Error('状态导致渲染错误');
      return (
        <button type="button" onClick={() => setBoom(true)}>
          触发错误
        </button>
      );
    }

    render(
      <ErrorBoundary>
        <StatefulThrower />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: '触发错误' }));
    expect(screen.getByRole('heading', { name: '页面渲染出现异常' })).toBeInTheDocument();
    const rendersBeforeReset = instanceCount;

    fireEvent.click(screen.getByRole('button', { name: '重置界面' }));
    // 子树被 key 重建：拿到新的组件实例且初始 state 为 false，不会再立即抛错。
    expect(screen.getByRole('button', { name: '触发错误' })).toBeInTheDocument();
    expect(instanceCount).toBeGreaterThan(rendersBeforeReset);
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
