import { describe, expect, it } from 'vitest';
import { RemoteHttpError } from '@/lib/aguiClient';
import { RemoteError } from '@/lib/remoteData';
import {
  classifyRemoteError,
  classifyRemoteStatus,
  remoteErrorDisplayMessage,
  remoteErrorStatusOf,
  remoteRejectionNotice,
} from '@/lib/remoteErrorPolicy';

describe('remote error policy', () => {
  it('classifies 401 as auth, 429/503/4xx as business and network/other 5xx as degrade', () => {
    expect(classifyRemoteStatus(401)).toBe('auth');
    for (const status of [400, 403, 404, 409, 429, 503]) {
      expect(classifyRemoteStatus(status)).toBe('business');
    }
    for (const status of [undefined, 500, 502, 504]) {
      expect(classifyRemoteStatus(status)).toBe('degrade');
    }
  });

  it('extracts status from both RemoteError and RemoteHttpError', () => {
    expect(remoteErrorStatusOf(new RemoteError('boom', 429))).toBe(429);
    expect(remoteErrorStatusOf(new RemoteHttpError(401, 'unauthorized'))).toBe(401);
    expect(remoteErrorStatusOf(new Error('network'))).toBeUndefined();
    expect(classifyRemoteError(new RemoteHttpError(401, 'unauthorized'))).toBe('auth');
    expect(classifyRemoteError(new RemoteError('down', 500))).toBe('degrade');
    expect(classifyRemoteError(new Error('offline'))).toBe('degrade');
  });

  it('builds unified rejection notices with server message override', () => {
    expect(remoteRejectionNotice(401)).toEqual({
      kind: 'auth',
      title: '需要访问令牌',
      description: '需要访问令牌：请在「连接设置」中保存访问令牌',
    });
    expect(remoteRejectionNotice(429, '服务端限流')).toEqual({
      kind: 'business',
      title: '请求过于频繁',
      description: '服务端限流',
    });
    expect(remoteRejectionNotice(401, 'HTTP 401').description).toBe(
      '需要访问令牌：请在「连接设置」中保存访问令牌',
    );
  });

  it('formats auth failures uniformly for RemoteError and RemoteHttpError', () => {
    expect(remoteErrorDisplayMessage(new RemoteHttpError(401, 'HTTP 401'))).toBe(
      '需要访问令牌：请在「连接设置」中保存访问令牌',
    );
    expect(remoteErrorDisplayMessage(new RemoteError('HTTP 401', 401))).toBe(
      '需要访问令牌：请在「连接设置」中保存访问令牌',
    );
    expect(remoteErrorDisplayMessage(new RemoteError('请求过于频繁', 429))).toBe('请求过于频繁');
    expect(remoteErrorDisplayMessage(new Error('network down'))).toBe('network down');
  });
});
