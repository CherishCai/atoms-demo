import { describe, expect, it, vi } from 'vitest';
import {
  MAX_TITLE_CHARS,
  MAX_TITLE_WORDS,
  TITLE_PLACEHOLDER,
  cleanTitle,
  countWords,
  generateSessionTitle,
  limitTitle,
  localTitle,
  normalizePrompt,
  provisionalTitle,
  shouldSummarize,
  tokenize,
} from '@/lib/sessionTitle';

describe('sessionTitle counting', () => {
  it('counts each CJK character as one word and splits other languages on whitespace/punctuation', () => {
    expect(countWords('帮我做一个协作工作台')).toBe(10);
    expect(countWords('hello world from rust')).toBe(4);
    expect(countWords('  帮我做一个  Rust + React 的协作工作台！ ')).toBe(13);
    expect(countWords('，。！？')).toBe(0);
    expect(tokenize('K8s 集群')).toEqual([
      { text: 'K8s', cjk: false },
      { text: '集', cjk: true },
      { text: '群', cjk: true },
    ]);
  });

  it('thresholds: ≤10 words direct, >10 words summarize', () => {
    expect(shouldSummarize('帮我做一个协作工作台')).toBe(false);
    expect(shouldSummarize('帮我做一个多智能体协作工作台')).toBe(true);
    expect(normalizePrompt('  帮我做\n一个工作台  ')).toBe('帮我做 一个工作台');
  });

  it('provisionalTitle keeps short prompts verbatim and truncates long ones to 24 chars', () => {
    expect(provisionalTitle('做一个工作台')).toBe('做一个工作台');
    expect(provisionalTitle('   ')).toBe(TITLE_PLACEHOLDER);
    const long = '一'.repeat(40);
    expect(Array.from(provisionalTitle(long))).toHaveLength(MAX_TITLE_CHARS);
  });
});

describe('sessionTitle generation', () => {
  it('returns the message directly when it has at most 10 words', async () => {
    const summarize = vi.fn(async () => '不应调用');
    const result = await generateSessionTitle('帮我做一个协作工作台', { summarize });
    expect(result).toEqual({ title: '帮我做一个协作工作台', source: 'message' });
    expect(summarize).not.toHaveBeenCalled();

    const multiline = await generateSessionTitle('  帮我做\n一个工作台  ', { summarize });
    expect(multiline).toEqual({ title: '帮我做 一个工作台', source: 'message' });
  });

  it('summarizes long messages, cleans the output and truncates to limits', async () => {
    const prompt = '帮我做一个 Rust + React 的多智能体协作工作台，支持流式输出与提问卡片';
    const result = await generateSessionTitle(prompt, {
      summarize: async () => '「标题：多智能体协作工作台」。',
    });
    expect(result).toEqual({ title: '多智能体协作工作台', source: 'llm' });

    const truncated = await generateSessionTitle(prompt, {
      summarize: async () => 'one two three four five six seven eight nine ten eleven',
    });
    expect(truncated.source).toBe('llm');
    expect(truncated.title).toBe('one two three four five');
    expect(countWords(truncated.title)).toBeLessThanOrEqual(MAX_TITLE_WORDS);
    expect(truncated.title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
  });

  it('falls back to the local rule when the summary fails or is empty', async () => {
    const prompt = '帮我做一个 Rust + React 的多智能体协作工作台';
    const failed = await generateSessionTitle(prompt, {
      summarize: async () => {
        throw new Error('network down');
      },
    });
    expect(failed).toEqual({ title: 'Rust React 多智能体协作工', source: 'fallback' });
    expect(countWords(failed.title)).toBeLessThanOrEqual(MAX_TITLE_WORDS);
    expect(Array.from(failed.title).length).toBeLessThanOrEqual(MAX_TITLE_CHARS);

    const empty = await generateSessionTitle(prompt, { summarize: async () => '「」。' });
    expect(empty.source).toBe('fallback');
    expect(empty.title).toBe('Rust React 多智能体协作工');
  });

  it('uses the local mock summary by default', async () => {
    const result = await generateSessionTitle('帮我做一个 Rust + React 的多智能体协作工作台', {
      delayMs: 0,
    });
    expect(result.source).toBe('llm');
    expect(result.title).toBe('Rust React 多智能体协作工');
  });

  it('cleans model titles: prefixes, quotes, edge punctuation and length limits', () => {
    expect(cleanTitle('  「产品路线图」 ')).toBe('产品路线图');
    expect(cleanTitle('标题: "Q4 增长计划"。')).toBe('Q4 增长计划');
    expect(cleanTitle('Title：发布清单')).toBe('发布清单');
    expect(cleanTitle('《团队协作方案》')).toBe('团队协作方案');
    expect(cleanTitle('「」。')).toBe('');
    expect(limitTitle('一二三四五六七八九十甲乙')).toBe('一二三四五六七八九');
    expect(limitTitle('a b c d e f g h i j')).toBe('a b c d e f g h i');
  });

  it('localTitle drops leading fillers and stopwords and truncates without ellipsis', () => {
    expect(localTitle('请帮我设计一个多智能体协作工作台')).toBe('多智能体协作工作台');
    expect(localTitle('帮我写一个 API 文档')).toBe('API 文档');
    const title = localTitle('帮我做一个 Rust + React 的多智能体协作工作台');
    expect(title).toBe('Rust React 多智能体协作工');
    expect(countWords(title)).toBeLessThanOrEqual(MAX_TITLE_WORDS);
    expect(Array.from(title).length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
  });
});
