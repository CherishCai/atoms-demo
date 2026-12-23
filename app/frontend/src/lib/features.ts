export interface ComingSoonFeature {
  key: string;
  title: string;
  description: string;
}

/** Secondary entries that are intentionally out of the first version. */
export const COMING_SOON: Record<string, ComingSoonFeature> = {
  resources: {
    key: 'resources',
    title: '资源库',
    description: '集中管理协作模板、提示词预设与可复用的 Agent 配置。',
  },
  schedules: {
    key: 'schedules',
    title: '定时任务',
    description: '按计划自动触发多智能体协作，例如每天早晨生成一份行业简报。',
  },
  invite: {
    key: 'invite',
    title: '邀请团队成员',
    description: '邀请成员加入工作空间，共同查看项目与协作会话。',
  },
  upgrade: {
    key: 'upgrade',
    title: '升级套餐',
    description: '解锁更多协作额度、更长上下文与团队协作能力。',
  },
  credits: {
    key: 'credits',
    title: '算力额度',
    description: '查看协作额度消耗与使用明细。',
  },
  notifications: {
    key: 'notifications',
    title: '通知中心',
    description: '集中查看协作完成提醒与系统消息。',
  },
  workspace: {
    key: 'workspace',
    title: '切换工作空间',
    description: '在多个工作空间之间切换，隔离不同团队的数据。',
  },
  tools: {
    key: 'tools',
    title: '连接你的工具',
    description: '把 GitHub、Notion、Slack 等工具接入多智能体工作台。',
  },
  attach: {
    key: 'attach',
    title: '附件上传',
    description: '上传文档、图片或数据文件，作为协作任务的输入材料。',
  },
  'single-agent': {
    key: 'single-agent',
    title: '单 Agent 模式',
    description: '只调度一个通用 Agent，适合简单的单点问答。',
  },
};

export function getFeature(key?: string): ComingSoonFeature {
  if (key && COMING_SOON[key]) return COMING_SOON[key];
  return {
    key: key ?? 'unknown',
    title: '即将上线',
    description: '该功能正在规划中，将在后续版本开放。',
  };
}
