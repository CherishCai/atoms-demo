import { useCallback, useEffect, useRef, useState } from 'react';

interface UsePolicyStateOptions<T extends string> {
  sessionId: string;
  /** 远端工作区工具是否启用；关闭时重置策略与保存态并丢弃在途响应。 */
  enabled: boolean;
  initial: T;
  getPolicy: (sessionId: string) => Promise<T>;
  setPolicy: (sessionId: string, policy: T) => Promise<T>;
  waitForRemoteWrites: () => Promise<void>;
  /** 远端恢复代数：变化时重新拉取策略，避免启动降级后长期展示旧值。 */
  reloadKey?: number;
  onSaved: (saved: T) => void;
  onSaveError: (err: unknown) => void;
}

export interface PolicyState<T extends string> {
  value: T;
  saving: boolean;
  change: (next: T) => void;
}

/**
 * 单个会话审批策略的状态机：启用时等待远端写入落库后加载策略，关闭或切换会话时重置；
 * 切换时用单调序号丢弃过期响应，先乐观更新，等待排队写入落库后再提交，失败回滚到原值；
 * 保存用 in-flight 标记串行化，避免同一 tick 内双击并发写入。
 */
export function usePolicyState<T extends string>({
  sessionId,
  enabled,
  initial,
  getPolicy,
  setPolicy,
  waitForRemoteWrites,
  reloadKey,
  onSaved,
  onSaveError,
}: UsePolicyStateOptions<T>): PolicyState<T> {
  const [value, setValue] = useState<T>(initial);
  const [saving, setSaving] = useState(false);
  const seqRef = useRef(0);
  const valueRef = useRef(value);
  const savingRef = useRef(false);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onSaveErrorRef = useRef(onSaveError);
  onSaveErrorRef.current = onSaveError;

  const applyValue = useCallback((next: T) => {
    valueRef.current = next;
    setValue(next);
  }, []);

  const applySaving = useCallback((next: boolean) => {
    savingRef.current = next;
    setSaving(next);
  }, []);

  useEffect(() => {
    // 关闭远端模式或切换会话：立即重置策略与保存态（避免闪现上一会话的策略），并使在途响应失效。
    seqRef.current += 1;
    applyValue(initial);
    applySaving(false);
    if (!enabled) return;
    let cancelled = false;
    const seq = seqRef.current;
    void (async () => {
      // 新会话从首页创建时会排队「创建会话 + 初始策略」，等待队列落库后再读取避免读到默认 auto。
      await waitForRemoteWrites();
      if (cancelled || seqRef.current !== seq) return;
      try {
        const policy = await getPolicy(sessionId);
        if (!cancelled && seqRef.current === seq) applyValue(policy);
      } catch {
        if (!cancelled && seqRef.current === seq) applyValue(initial);
      }
    })();
    return () => {
      cancelled = true;
      seqRef.current += 1;
    };
  }, [
    sessionId,
    enabled,
    initial,
    getPolicy,
    waitForRemoteWrites,
    reloadKey,
    applyValue,
    applySaving,
  ]);

  const change = useCallback(
    (next: T) => {
      if (next === valueRef.current || savingRef.current) return;
      const seq = ++seqRef.current;
      const previous = valueRef.current;
      applySaving(true);
      applyValue(next);
      void (async () => {
        try {
          // 新会话排队创建尚未落库时切换策略会 404：先等待队列内的远端写入完成。
          await waitForRemoteWrites();
          if (seqRef.current !== seq) return;
          const saved = await setPolicy(sessionId, next);
          if (seqRef.current !== seq) return;
          applySaving(false);
          applyValue(saved);
          onSavedRef.current(saved);
        } catch (err: unknown) {
          if (seqRef.current !== seq) return;
          applySaving(false);
          applyValue(previous);
          onSaveErrorRef.current(err);
        }
      })();
    },
    [sessionId, setPolicy, waitForRemoteWrites, applyValue, applySaving],
  );

  return { value, saving, change };
}
