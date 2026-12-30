import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Check, FolderKanban, FolderPlus, MessagesSquare, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useWorkspaceActions, useWorkspaceState } from '@/lib/workspace';
import { isRemoteDataEnabled } from '@/lib/remoteData';
import type { Project } from '@/lib/types';
import { relativeTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/sonner';
import {
  CreateProjectDialog,
  DeleteProjectDialog,
  DeleteSessionDialog,
  EditProjectDialog,
} from './projects/ProjectDialogs';

export default function ProjectsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useWorkspaceState();
  const {
    createProject,
    updateProject,
    deleteProject,
    setActiveProject,
    createSession,
    updateSession,
    deleteSession,
    addUserMessage,
  } = useWorkspaceActions();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  /** 正在编辑的项目及其表单草稿。 */
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editInstructions, setEditInstructions] = useState('');
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  /** 会话搜索词（按标题 / 会话 ID 过滤当前项目的会话记录）。 */
  const [sessionQuery, setSessionQuery] = useState('');
  /** 正在行内重命名的会话 id 与草稿（Enter 保存 / Esc 取消）。 */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  /** 待确认删除的会话（使用确认弹窗，不调用原生 confirm）。 */
  const [pendingDeleteSession, setPendingDeleteSession] = useState<{ id: string; title: string } | null>(null);

  const activeProjectId = state.active_project_id ?? state.projects[0]?.id ?? null;
  const activeProject = state.projects.find((p) => p.id === activeProjectId) ?? null;

  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setDialogOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const projectSessions = useMemo(() => {
    if (!activeProject) return [];
    return state.sessions
      .filter((s) => s.project_id === activeProject.id)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  }, [activeProject, state.sessions]);

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    if (!q) return projectSessions;
    return projectSessions.filter(
      (s) => s.title.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
    );
  }, [projectSessions, sessionQuery]);

  /** Per-project session counts (avoids filtering all sessions for every project card). */
  const projectSessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of state.sessions) {
      counts.set(s.project_id, (counts.get(s.project_id) ?? 0) + 1);
    }
    return counts;
  }, [state.sessions]);

  /** Aggregated task / file counts for the active project's sessions. */
  const activeProjectStats = useMemo(() => {
    const sessionIds = new Set(projectSessions.map((s) => s.id));
    let taskCount = 0;
    for (const t of state.tasks) if (sessionIds.has(t.session_id)) taskCount += 1;
    let fileCount = 0;
    for (const f of state.files) if (sessionIds.has(f.session_id)) fileCount += 1;
    return { taskCount, fileCount };
  }, [projectSessions, state.tasks, state.files]);

  /** Per-session message and task counts used by the session rows. */
  const sessionStats = useMemo(() => {
    const stats = new Map<string, { messages: number; taskDone: number; taskTotal: number }>();
    const ensure = (id: string) => {
      let entry = stats.get(id);
      if (!entry) {
        entry = { messages: 0, taskDone: 0, taskTotal: 0 };
        stats.set(id, entry);
      }
      return entry;
    };
    for (const m of state.messages) ensure(m.session_id).messages += 1;
    for (const t of state.tasks) {
      const entry = ensure(t.session_id);
      entry.taskTotal += 1;
      if (t.status === 'done') entry.taskDone += 1;
    }
    return stats;
  }, [state.messages, state.tasks]);

  useEffect(() => {
    if (renamingId) renameInputRef.current?.focus();
  }, [renamingId]);

  const startRename = (id: string, title: string) => {
    setRenamingId(id);
    setRenameValue(title);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue('');
  };

  const commitRename = (id: string, fallbackTitle: string) => {
    const next = renameValue.trim();
    setRenamingId(null);
    setRenameValue('');
    if (!next || next === fallbackTitle) return;
    updateSession(id, { title: next });
    toast('会话已重命名', { description: next });
  };

  const handleDeleteSession = () => {
    if (!pendingDeleteSession) return;
    deleteSession(pendingDeleteSession.id);
    toast('会话已删除', { description: pendingDeleteSession.title });
    setPendingDeleteSession(null);
  };

  const handleCreate = () => {
    const clean = name.trim();
    if (!clean) {
      toast('请填写项目名称');
      return;
    }
    createProject(clean, description, instructions);
    setName('');
    setDescription('');
    setInstructions('');
    setDialogOpen(false);
    toast('项目已创建', { description: clean });
  };

  const startEditProject = (project: Project) => {
    setEditingProjectId(project.id);
    setEditName(project.name);
    setEditDescription(project.description);
    setEditInstructions(project.instructions ?? '');
  };

  const handleSaveProject = () => {
    if (!editingProjectId) return;
    const clean = editName.trim();
    if (!clean) {
      toast('请填写项目名称');
      return;
    }
    updateProject(editingProjectId, {
      name: clean,
      description: editDescription.trim(),
      instructions: editInstructions.trim(),
    });
    setEditingProjectId(null);
    toast('项目信息已更新', { description: clean });
  };

  const handleDelete = () => {
    if (!pendingDelete) return;
    deleteProject(pendingDelete);
    setPendingDelete(null);
    toast('项目及其会话已删除');
  };

  const handleNewSession = (projectId: string) => {
    const session = createSession(projectId, '新的协作会话', 'idle');
    navigate(`/sessions/${session.id}`);
  };

  const continueConversation = (sessionId: string, prompt: string) => {
    if (isRemoteDataEnabled()) {
      // 远端已有会话：交由会话页先完成远端水合（加载历史消息 / 任务 / 文件），
      // 再基于历史计算 seq / firstUserMessage 写入本轮用户消息，避免跳过刷新导致数据错乱。
      navigate(`/sessions/${sessionId}?new=1`, { state: { continuePrompt: prompt } });
      return;
    }
    addUserMessage(sessionId, prompt);
    navigate(`/sessions/${sessionId}?new=1`);
  };

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-[1180px] px-4 pb-14 pt-8 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-[24px] font-extrabold tracking-tight text-ink sm:text-[28px]">项目</h1>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-muted">
              每个项目下可以发起多条多智能体协作会话，消息、任务与产出文件都会持久保存。
            </p>
          </div>
          <Button
            type="button"
            onClick={() => setDialogOpen(true)}
            className="h-9 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-brand"
          >
            <Plus className="h-4 w-4" aria-hidden />
            新建项目
          </Button>
        </div>

        <div className="mt-6 grid gap-4 lg:grid-cols-[340px_1fr]">
          {/* Project list */}
          <div>
            <div className="mb-2 flex items-center justify-between px-1">
              <span className="text-[12px] font-semibold text-ink-muted">全部项目</span>
              <span className="font-mono-num text-[12px] text-ink-muted">{state.projects.length}</span>
            </div>
            {state.projects.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-line bg-surface px-4 py-8 text-center">
                <FolderPlus className="mx-auto h-6 w-6 text-ink-muted" aria-hidden />
                <p className="mt-2 text-[13.5px] font-semibold text-ink">还没有项目</p>
                <p className="mt-1 text-[12.5px] text-ink-muted">创建一个项目来组织你的多智能体会话。</p>
              </div>
            ) : (
              <ul className="space-y-2">
                {state.projects.map((p) => {
                  const active = p.id === activeProjectId;
                  const count = projectSessionCounts.get(p.id) ?? 0;
                  return (
                    <li key={p.id}>
                      <div
                        className={cn(
                          'group rounded-2xl border bg-surface p-3.5 transition-colors',
                          active ? 'border-ink/25' : 'border-line hover:border-ink/15',
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveProject(p.id)}
                          className="flex w-full items-start gap-2.5 text-left"
                        >
                          <span
                            className={cn(
                              'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl',
                              active ? 'bg-brand text-white' : 'bg-secondary text-ink-muted',
                            )}
                            aria-hidden
                          >
                            <FolderKanban className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[14px] font-semibold text-ink">
                              {p.name}
                            </span>
                            <span className="mt-0.5 line-clamp-2 block text-[12.5px] leading-relaxed text-ink-muted">
                              {p.description || '暂无项目说明'}
                            </span>
                            <span className="mt-1.5 flex items-center gap-2 text-[11.5px] text-ink-muted">
                              <span>{count} 个会话</span>
                              <span aria-hidden>·</span>
                              <span>更新于 {relativeTime(p.updated_at)}</span>
                            </span>
                          </span>
                        </button>
                        <div className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5">
                          <button
                            type="button"
                            onClick={() => handleNewSession(p.id)}
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2.5 text-[12px] font-semibold text-ink transition-colors hover:bg-secondary"
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden />
                            新建会话
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingDelete(p.id)}
                            className="ml-auto inline-flex h-7 w-7 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-destructive/10 hover:text-destructive"
                            aria-label={`删除项目 ${p.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Active project detail */}
          <div className="min-w-0">
            {activeProject ? (
              <div className="rounded-2xl border border-line bg-surface p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <span className="text-[11.5px] font-semibold uppercase tracking-wide text-brand">
                      当前项目
                    </span>
                    <h2 className="mt-1 text-[20px] font-extrabold tracking-tight text-ink">
                      {activeProject.name}
                    </h2>
                    <p className="mt-1.5 max-w-[620px] text-[13.5px] leading-relaxed text-ink-muted">
                      {activeProject.description || '暂无项目说明。'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => startEditProject(activeProject)}
                      aria-label="编辑项目说明与规范"
                      className="h-9 rounded-full border-line !bg-transparent px-4 text-[13px] font-semibold text-ink hover:!bg-secondary"
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden />
                      编辑项目
                    </Button>
                    <Button
                      type="button"
                      onClick={() => handleNewSession(activeProject.id)}
                      className="h-9 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-brand"
                    >
                      <Plus className="h-4 w-4" aria-hidden />
                      新建协作会话
                    </Button>
                  </div>
                </div>

                <div className="mt-5 grid grid-cols-3 gap-3">
                  {[
                    { label: '会话', value: projectSessions.length },
                    { label: '任务', value: activeProjectStats.taskCount },
                    { label: '产出文件', value: activeProjectStats.fileCount },
                  ].map((stat) => (
                    <div key={stat.label} className="rounded-xl border border-line bg-canvas px-3.5 py-3">
                      <div className="font-mono-num text-[20px] font-bold text-ink">{stat.value}</div>
                      <div className="mt-0.5 text-[12px] text-ink-muted">{stat.label}</div>
                    </div>
                  ))}
                </div>

                <div
                  data-testid="project-instructions"
                  className="mt-4 rounded-xl border border-line bg-canvas px-3.5 py-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[12px] font-semibold text-ink-muted">项目规范</h3>
                    <button
                      type="button"
                      onClick={() => startEditProject(activeProject)}
                      className="text-[11.5px] font-semibold text-brand transition-colors hover:underline"
                    >
                      编辑规范
                    </button>
                  </div>
                  {activeProject.instructions?.trim() ? (
                    <p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink line-clamp-4">
                      {activeProject.instructions}
                    </p>
                  ) : (
                    <p className="mt-1.5 text-[12.5px] text-ink-muted">
                      暂无项目规范，点击「编辑规范」补充协作约定与交付要求。
                    </p>
                  )}
                </div>

                <div className="mt-5">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[13px] font-bold text-ink">会话记录</h3>
                    {projectSessions.length > 0 && (
                      <div className="relative w-full sm:w-[240px]">
                        <Search
                          className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
                          aria-hidden
                        />
                        <Input
                          value={sessionQuery}
                          onChange={(e) => setSessionQuery(e.target.value)}
                          placeholder="搜索会话标题或 ID"
                          aria-label="搜索会话"
                          className="h-8 rounded-lg border-line bg-canvas pl-8 pr-7 text-[12.5px] focus-visible:ring-brand"
                        />
                        {sessionQuery && (
                          <button
                            type="button"
                            onClick={() => setSessionQuery('')}
                            className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-ink-muted transition-colors hover:text-ink"
                            aria-label="清除搜索"
                          >
                            <X className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {projectSessions.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-line px-4 py-7 text-center">
                      <MessagesSquare className="mx-auto h-5 w-5 text-ink-muted" aria-hidden />
                      <p className="mt-2 text-[13px] font-medium text-ink">这个项目还没有会话</p>
                      <p className="mt-1 text-[12.5px] text-ink-muted">
                        新建一个协作会话，或在首页输入需求自动创建。
                      </p>
                      <button
                        type="button"
                        onClick={() => navigate('/')}
                        className="mt-3 inline-flex h-8 items-center rounded-full border border-line bg-surface px-3.5 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary"
                      >
                        去首页输入想法
                      </button>
                    </div>
                  ) : filteredSessions.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-line px-4 py-7 text-center">
                      <Search className="mx-auto h-5 w-5 text-ink-muted" aria-hidden />
                      <p className="mt-2 text-[13px] font-medium text-ink">没有匹配的会话</p>
                      <p className="mt-1 text-[12.5px] text-ink-muted">
                        换个关键词，或清除搜索查看全部会话。
                      </p>
                      <button
                        type="button"
                        onClick={() => setSessionQuery('')}
                        className="mt-3 inline-flex h-8 items-center rounded-full border border-line bg-surface px-3.5 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary"
                      >
                        清除搜索
                      </button>
                    </div>
                  ) : (
                    <ul className="space-y-2">
                      {filteredSessions.map((s) => {
                        const rowStats = sessionStats.get(s.id);
                        const count = rowStats?.messages ?? 0;
                        const taskDone = rowStats?.taskDone ?? 0;
                        const taskTotal = rowStats?.taskTotal ?? 0;
                        const renaming = renamingId === s.id;
                        return (
                          <li
                            key={s.id}
                            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-canvas px-3.5 py-3"
                          >
                            <span
                              className={cn(
                                'h-2 w-2 shrink-0 rounded-full',
                                s.status === 'running' ? 'bg-run' : 'bg-ok',
                              )}
                              aria-hidden
                            />
                            {renaming ? (
                              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                <Input
                                  ref={renameInputRef}
                                  value={renameValue}
                                  onChange={(e) => setRenameValue(e.target.value)}
                                  onKeyDown={(e) => {
                                    // 输入法组合期间（如中文选词）的按键不触发提交或取消。
                                    if (e.nativeEvent.isComposing) return;
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      commitRename(s.id, s.title);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      cancelRename();
                                    }
                                  }}
                                  aria-label={`重命名会话 ${s.title}`}
                                  maxLength={60}
                                  className="h-8 min-w-0 flex-1 rounded-lg border-line bg-surface text-[13px] font-semibold focus-visible:ring-brand"
                                />
                                <button
                                  type="button"
                                  onClick={() => commitRename(s.id, s.title)}
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-ink text-white transition-colors hover:bg-brand"
                                  aria-label="保存会话名称"
                                >
                                  <Check className="h-4 w-4" aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  onClick={cancelRename}
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted transition-colors hover:text-ink"
                                  aria-label="取消重命名"
                                >
                                  <X className="h-4 w-4" aria-hidden />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => navigate(`/sessions/${s.id}`)}
                                className="min-w-0 flex-1 text-left"
                              >
                                <span className="block truncate text-[13.5px] font-semibold text-ink hover:text-brand">
                                  {s.title}
                                </span>
                                <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-muted">
                                  <span>{count} 条消息</span>
                                  <span aria-hidden>·</span>
                                  <span>
                                    任务 {taskDone}/{taskTotal}
                                  </span>
                                  <span aria-hidden>·</span>
                                  <span>{relativeTime(s.updated_at)}</span>
                                </span>
                              </button>
                            )}
                            {!renaming && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => startRename(s.id, s.title)}
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
                                  aria-label={`重命名会话 ${s.title}`}
                                >
                                  <Pencil className="h-3.5 w-3.5" aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => navigate(`/sessions/${s.id}`)}
                                  className="inline-flex h-8 shrink-0 items-center rounded-lg border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary"
                                >
                                  打开
                                </button>
                                {s.status !== 'running' && (
                                  <button
                                    type="button"
                                    onClick={() => continueConversation(s.id, '请补充说明下一步可以如何扩展，并给出具体建议。')}
                                    className="inline-flex h-8 shrink-0 items-center rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand"
                                  >
                                    继续追问
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setPendingDeleteSession({ id: s.id, title: s.title })}
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-destructive/10 hover:text-destructive"
                                  aria-label={`删除会话 ${s.title}`}
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                </button>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-line bg-surface px-6 py-14 text-center">
                <FolderPlus className="mx-auto h-6 w-6 text-ink-muted" aria-hidden />
                <p className="mt-2 text-[14px] font-semibold text-ink">选择或创建一个项目</p>
                <p className="mt-1 text-[12.5px] text-ink-muted">项目用于把相关的协作会话与产出文件归在一起。</p>
              </div>
            )}
          </div>
        </div>
      </div>

      <CreateProjectDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        name={name}
        onNameChange={setName}
        description={description}
        onDescriptionChange={setDescription}
        instructions={instructions}
        onInstructionsChange={setInstructions}
        onCreate={handleCreate}
      />
      <EditProjectDialog
        open={editingProjectId !== null}
        onOpenChange={(open) => !open && setEditingProjectId(null)}
        name={editName}
        onNameChange={setEditName}
        description={editDescription}
        onDescriptionChange={setEditDescription}
        instructions={editInstructions}
        onInstructionsChange={setEditInstructions}
        onSave={handleSaveProject}
      />
      <DeleteProjectDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        onConfirm={handleDelete}
      />
      <DeleteSessionDialog
        open={pendingDeleteSession !== null}
        onOpenChange={(open) => !open && setPendingDeleteSession(null)}
        title={pendingDeleteSession?.title ?? ''}
        onConfirm={handleDeleteSession}
      />
    </AppShell>
  );
}
