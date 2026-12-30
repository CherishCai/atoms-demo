import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RemoteError,
  cachedProbeFailure,
  remoteOperational,
} from '@/lib/remoteData';
import { RemoteHttpError } from '@/lib/aguiClient';
import { handleRemoteFailure } from '@/lib/workspace/remoteFailure';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';

describe('handleRemoteFailure unified policy', () => {
  beforeEach(() => {
    setupRemoteTestEnv();
  });

  afterEach(() => {
    teardownRemoteTestEnv();
  });

  it('shows the auth prompt on 401 without degrading the backend', () => {
    const notify = vi.fn();
    const outcome = handleRemoteFailure(
      new RemoteError('HTTP 401', 401),
      notify,
    );
    expect(outcome).toBe('auth');
    expect(notify).toHaveBeenCalledWith('需要访问令牌：请在「连接设置」中保存访问令牌', {
      title: '需要访问令牌',
      skipDegrade: true,
    });
    expect(cachedProbeFailure()).toBeNull();
    expect(remoteOperational()).toBe(true);
  });

  it.each([429, 503, 400, 403, 404, 409])(
    'treats HTTP %i as a business rejection without degrading or notifying fallback',
    (status) => {
      const notify = vi.fn();
      const outcome = handleRemoteFailure(new RemoteError('rejected', status), notify);
      expect(outcome).toBe('business');
      expect(notify).not.toHaveBeenCalled();
      expect(cachedProbeFailure()).toBeNull();
      expect(remoteOperational()).toBe(true);
    },
  );

  it('uses the unified policy for RemoteHttpError 401 auth and 429 business rejections', () => {
    const authNotify = vi.fn();
    const authOutcome = handleRemoteFailure(new RemoteHttpError(401, 'HTTP 401'), authNotify);
    expect(authOutcome).toBe('auth');
    expect(authNotify).toHaveBeenCalledWith('需要访问令牌：请在「连接设置」中保存访问令牌', {
      title: '需要访问令牌',
      skipDegrade: true,
    });
    expect(cachedProbeFailure()).toBeNull();

    const rateNotify = vi.fn();
    const rateOutcome = handleRemoteFailure(new RemoteHttpError(429, 'too many'), rateNotify);
    expect(rateOutcome).toBe('business');
    expect(rateNotify).not.toHaveBeenCalled();
    expect(cachedProbeFailure()).toBeNull();
    expect(remoteOperational()).toBe(true);
  });

  it('degrades and notifies on other 5xx responses', () => {
    const notify = vi.fn();
    const outcome = handleRemoteFailure(new RemoteError('internal boom', 500), notify);
    expect(outcome).toBe('degraded');
    expect(notify).toHaveBeenCalledWith('internal boom');
    expect(cachedProbeFailure()).toBe('internal boom');
    expect(remoteOperational()).toBe(false);
  });

  it('degrades and notifies on network errors without a status code', () => {
    const notify = vi.fn();
    const outcome = handleRemoteFailure(new Error('network down'), notify);
    expect(outcome).toBe('degraded');
    expect(notify).toHaveBeenCalledWith('network down');
    expect(cachedProbeFailure()).toBe('network down');
    expect(remoteOperational()).toBe(false);
  });
});
