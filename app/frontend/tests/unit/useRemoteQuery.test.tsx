import { deferred } from '../helpers/async';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useRemoteQuery } from '@/hooks/useRemoteQuery';

describe('useRemoteQuery', () => {
  it('ignores stale responses after deps change and only applies the latest generation', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const fetcher = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) =>
        useRemoteQuery({
          enabled: true,
          fetcher,
          deps: [key],
        }),
      { initialProps: { key: 'a' } },
    );
    expect(result.current.loading).toBe(true);

    rerender({ key: 'b' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.resolve('stale');
      await first.promise;
    });
    expect(result.current.data).toBeNull();
    expect(result.current.loading).toBe(true);

    await act(async () => {
      second.resolve('fresh');
      await second.promise;
    });
    await waitFor(() => expect(result.current.data).toBe('fresh'));
    expect(result.current.loading).toBe(false);
  });

  it('supports silent errors, error formatting and manual refresh', async () => {
    const silentFetcher = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('boom'));
    const silent = renderHook(() =>
      useRemoteQuery({
        enabled: true,
        fetcher: silentFetcher,
        silentError: true,
      }),
    );
    await waitFor(() => expect(silent.result.current.loading).toBe(false));
    expect(silent.result.current.error).toBeNull();
    expect(silent.result.current.data).toBeNull();
    silent.unmount();

    const noisyFetcher = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('ok');
    const noisy = renderHook(() =>
      useRemoteQuery({
        enabled: true,
        fetcher: noisyFetcher,
        formatError: (err) => `formatted:${(err as Error).message}`,
      }),
    );
    await waitFor(() => expect(noisy.result.current.error).toBe('formatted:boom'));
    act(() => noisy.result.current.refresh());
    await waitFor(() => expect(noisy.result.current.data).toBe('ok'));
    expect(noisy.result.current.error).toBeNull();
  });

  it('clears previous data while reloading when clearOnReload is enabled', async () => {
    const second = deferred<string>();
    const fetcher = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('first')
      .mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) =>
        useRemoteQuery({ enabled: true, fetcher, clearOnReload: true, deps: [key] }),
      { initialProps: { key: 'a' } },
    );
    await waitFor(() => expect(result.current.data).toBe('first'));
    rerender({ key: 'b' });
    await waitFor(() => expect(result.current.data).toBeNull());
    expect(result.current.loading).toBe(true);
    await act(async () => {
      second.resolve('second');
      await second.promise;
    });
    await waitFor(() => expect(result.current.data).toBe('second'));
  });

  it('clears state when disabled and does not call the fetcher', async () => {
    const fetcher = vi.fn<() => Promise<string>>().mockResolvedValue('value');
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useRemoteQuery({ enabled, fetcher }),
      { initialProps: { enabled: false } },
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toBe('value'));

    rerender({ enabled: false });
    await waitFor(() => expect(result.current.data).toBeNull());
    expect(result.current.loading).toBe(false);
  });
});
