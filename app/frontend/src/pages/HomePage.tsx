import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Clapperboard, Gamepad2, Link2, Presentation, Video } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { AgentOrbit } from '@/components/common/AgentOrbit';
import { Composer } from '@/components/chat/Composer';
import { useComingSoon } from '@/components/common/ComingSoon';
import { useWorkspaceActions, useWorkspaceState } from '@/lib/workspace';
import { isRemoteDataEnabled } from '@/lib/remoteData';
import type { AttachmentMeta, PendingAttachment, WriteApprovalPolicy } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import { HOME_GREETING } from '@/components/common/workspaceIdentity';
import { composerDraftKey, writeStoredDraft } from '@/components/chat/draftStorage';
import {
  attachmentErrorMessage,
  localAttachmentMeta,
  pendingFromFile,
  shouldUploadAttachmentsRemote,
  uploadAttachmentRemote,
  deleteAttachmentRemote,
  validateAttachmentFile,
} from '@/lib/attachments';

const QUICK_PROMPTS = [
  { label: '幻灯片', icon: Presentation, prompt: '帮我规划一份 10 页的产品发布幻灯片大纲，并给出每页要点。' },
  { label: '游戏', icon: Gamepad2, prompt: '设计一个轻量网页小游戏，说明玩法、关卡与数据结构，并给出核心代码。' },
  { label: '视频', icon: Video, prompt: '为一个 30 秒的产品宣传视频写分镜脚本，包含画面、旁白与字幕。' },
];

const TOOLS = ['GitHub', 'Notion', 'Slack', 'Figma', 'Linear', 'Drive'];
const WRITE_POLICY_STORAGE_KEY = 'atoms.writeApprovalPolicy.v1';

function readStoredWritePolicy(): WriteApprovalPolicy {
  try {
    return window.localStorage.getItem(WRITE_POLICY_STORAGE_KEY) === 'ask' ? 'ask' : 'auto';
  } catch {
    return 'auto';
  }
}

export default function HomePage() {
  const [prompt, setPrompt] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);
  const [writePolicy, setWritePolicy] = useState<WriteApprovalPolicy>(readStoredWritePolicy);
  const workspaceToolsEnabled = isRemoteDataEnabled();
  const navigate = useNavigate();
  const { openComingSoon } = useComingSoon();
  const state = useWorkspaceState();
  const { createProject, createSession, addUserMessage, deleteSession, waitForRemoteWrites } =
    useWorkspaceActions();

  const activeProject = state.projects.find((p) => p.id === state.active_project_id) ?? state.projects[0];

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of uploadControllersRef.current.values()) controller.abort();
      uploadControllersRef.current.clear();
    };
  }, []);

  const handleFilesSelected = useCallback((files: File[]) => {
    const additions = files.map((file) => {
      const pending = pendingFromFile(file);
      const error = validateAttachmentFile(file);
      return error ? { ...pending, status: 'error' as const, error } : pending;
    });
    setPendingAttachments((prev) => [...prev, ...additions]);
  }, []);

  const handleRemoveAttachment = useCallback((key: string) => {
    setPendingAttachments((prev) => prev.filter((item) => item.key !== key));
  }, []);

  const handleRetryAttachment = useCallback((key: string) => {
    setPendingAttachments((prev) =>
      prev.map((item) => {
        if (item.key !== key || !item.file) return item;
        const error = validateAttachmentFile(item.file);
        if (error) return { ...item, status: 'error' as const, error };
        return { ...item, status: 'ready' as const, error: undefined };
      }),
    );
  }, []);

  const startSession = async (text: string) => {
    const clean = text.trim();
    if (!clean || sending) return;
    if (pendingAttachments.some((item) => item.status !== 'ready')) return;
    const readyFiles = pendingAttachments.filter((item) => item.status === 'ready' && item.file);

    // Reuse the active project. If the workspace is empty, bootstrap one on the fly.
    const project = activeProject ?? createProject('我的第一个项目', '由首页输入自动创建的项目。');
    setSending(true);
    const session = createSession(project.id, clean, 'running', {
      writePolicy: workspaceToolsEnabled ? writePolicy : undefined,
    });

    let attachments: AttachmentMeta[] = [];
    if (readyFiles.length > 0) {
      if (shouldUploadAttachmentsRemote()) {
        setPendingAttachments((prev) =>
          prev.map((item) =>
            readyFiles.some((ready) => ready.key === item.key)
              ? { ...item, status: 'uploading' as const, error: undefined }
              : item,
          ),
        );
        // 首页首条消息：会话由 createSession 入队远端创建，等其落库后再上传附件。
        await waitForRemoteWrites();
        if (!mountedRef.current) {
          deleteSession(session.id);
          return;
        }
        const results = await Promise.all(
          readyFiles.map(async (item) => {
            const controller = new AbortController();
            uploadControllersRef.current.set(item.key, controller);
            try {
              const meta = await uploadAttachmentRemote(session.id, item.file!, controller.signal);
              return { item, meta };
            } catch (err) {
              return { item, error: attachmentErrorMessage(err) };
            } finally {
              uploadControllersRef.current.delete(item.key);
            }
          }),
        );
        if (!mountedRef.current) {
          for (const result of results) {
            if ('meta' in result && result.meta) {
              void deleteAttachmentRemote(session.id, result.meta.id).catch(() => undefined);
            }
          }
          deleteSession(session.id);
          return;
        }
        const failures = results.filter(
          (result): result is { item: PendingAttachment; error: string } => 'error' in result,
        );
        if (failures.length > 0) {
          // 回滚本次创建的空会话；保留待发送附件并标记失败项供重试 / 移除。
          for (const result of results) {
            if ('meta' in result && result.meta) {
              void deleteAttachmentRemote(session.id, result.meta.id).catch(() => undefined);
            }
          }
          deleteSession(session.id);
          setPendingAttachments((prev) =>
            prev.map((item) => {
              const result = results.find((entry) => entry.item.key === item.key);
              if (!result) return item;
              if ('meta' in result && result.meta) {
                return { ...item, status: 'ready' as const, attachment: undefined, error: undefined };
              }
              return { ...item, status: 'error' as const, error: result.error };
            }),
          );
          toast('附件上传失败', {
            description: failures.map((entry) => `${entry.item.filename}：${entry.error}`).join('；'),
          });
          setSending(false);
          return;
        }
        attachments = results
          .filter((result) => 'meta' in result && Boolean(result.meta))
          .map((result) => result.meta as AttachmentMeta);
      } else {
        attachments = readyFiles.map((item) => localAttachmentMeta(session.id, item.file!));
      }
    }

    addUserMessage(session.id, clean, attachments);
    // Clear the home draft before navigating away so a sent prompt is not restored later.
    writeStoredDraft(composerDraftKey('home'), '');
    setPrompt('');
    setPendingAttachments([]);
    setSending(false);

    // The session page picks up `?new=1` and drives the demo run for this message.
    navigate(`/sessions/${session.id}?new=1`);
  };

  const handleChangeWritePolicy = useCallback((next: WriteApprovalPolicy) => {
    setWritePolicy(next);
    try {
      window.localStorage.setItem(WRITE_POLICY_STORAGE_KEY, next);
    } catch {
      // localStorage 不可用时仅保留本次页面状态。
    }
  }, []);

  const handleQuick = (text: string) => {
    setPrompt(text);
    toast('已填入示例需求，可直接发送或继续修改', { duration: 2200 });
  };

  return (
    <AppShell>
      <div className="px-5 pb-12 pt-12 sm:px-8 sm:pt-16 lg:pt-14">
        <div className="mx-auto w-full max-w-[820px]">
          <div className="flex flex-col items-center text-center">
            <AgentOrbit className="h-[170px] w-auto sm:h-[200px]" />

            <h1 className="mt-7 text-balance text-[26px] font-extrabold leading-[1.28] tracking-[-0.02em] text-ink sm:text-[34px]">
              {HOME_GREETING}
            </h1>
            <p className="mt-3 max-w-[560px] text-[14px] leading-relaxed text-ink-muted">
              主控 Agent 拆解任务，分派给调研、写作、编码与评审子 Agent 协作完成，并汇总结果回复你。
            </p>
          </div>

          <div className="mt-7">
            <Composer
              value={prompt}
              onChange={setPrompt}
              onSubmit={() => void startSession(prompt)}
              attachments={pendingAttachments}
              onFilesSelected={handleFilesSelected}
              onRemoveAttachment={handleRemoveAttachment}
              onRetryAttachment={handleRetryAttachment}
              disabled={sending}
              onVoice={() => openComingSoon('tools')}
              onSingleAgent={() => openComingSoon('single-agent')}
              draftKey="home"
              workspaceToolsEnabled={workspaceToolsEnabled}
              writePolicy={writePolicy}
              onChangeWritePolicy={handleChangeWritePolicy}
            />
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-2 text-[12.5px] text-ink-muted">
            <button
              type="button"
              onClick={() => openComingSoon('tools')}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors hover:text-ink"
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden />
              将你的工具连接到 Atoms
            </button>
            <div className="flex items-center gap-1.5">
              {TOOLS.map((t, i) => (
                <span
                  key={t}
                  className="flex h-6 w-6 items-center justify-center rounded-full border border-line bg-surface text-[10px] font-bold"
                  style={{ color: ['#24292F', '#221F1C', '#611F69', '#A259FF', '#5E6AD2', '#1A73E8'][i] }}
                  title={t}
                  aria-label={t}
                >
                  {t.slice(0, 1)}
                </span>
              ))}
            </div>
          </div>

          <div className="mt-7 flex flex-wrap items-center justify-center gap-2">
            {QUICK_PROMPTS.map((q) => {
              const Icon = q.icon;
              return (
                <button
                  key={q.label}
                  type="button"
                  onClick={() => handleQuick(q.prompt)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full border border-line bg-surface px-4 text-[13px] font-medium text-ink transition-colors hover:border-ink/20 hover:bg-secondary"
                >
                  <Icon className="h-4 w-4 text-ink-muted" aria-hidden />
                  {q.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => openComingSoon('tools')}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-dashed border-line px-4 text-[13px] font-medium text-ink-muted transition-colors hover:border-ink/25 hover:text-ink"
            >
              <Clapperboard className="h-4 w-4" aria-hidden />
              更多能力
            </button>
          </div>

          <div className="mt-10 flex flex-wrap items-center justify-center gap-x-5 gap-y-1.5 text-[12px] text-ink-muted/85">
            <span>预置 5 个 Agent 角色</span>
            <span aria-hidden>·</span>
            <span>过程可视化</span>
            <span aria-hidden>·</span>
            <span>本地持久化</span>
            <span aria-hidden>·</span>
            <span>可对接 Rust 后端</span>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
