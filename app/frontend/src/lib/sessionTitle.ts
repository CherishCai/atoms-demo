import type { SessionTitleSource } from './types';

/**
 * 会话标题生成规则（前后端口径一致，见 rust-backend/src/title.rs）：
 * - 计数以「词」为单位：CJK 字符（汉字 / 假名 / 谚文）每个字符计 1 个词，
 *   其他语言的连续字母数字串（按空白与标点切分）每个片段计 1 个词；
 * - 首条用户消息 ≤ 10 个词：规范化空白后直接作为标题（source = 'message'）；
 * - 首条用户消息 > 10 个词：走总结（source = 'llm'），失败 / 未启用模型时回退本地规则（source = 'fallback'）；
 * - 所有生成标题（总结与回退）均限制在 ≤ 9 个词且 ≤ 24 个字符，去掉引号与多余标点。
 */

export const MAX_DIRECT_WORDS = 10;
export const MAX_TITLE_WORDS = 9;
export const MAX_TITLE_CHARS = 24;
export const TITLE_PLACEHOLDER = '新的协作会话';

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

/** 去掉首部的客套 / 请求前缀，让本地标题更接近关键词。 */
const LEADING_FILLERS = [
  '请帮我',
  '帮我',
  '请你',
  '请',
  '我想',
  '我要',
  '给我',
  '做一个',
  '做个',
  '写一个',
  '写一份',
  '设计一个',
  '生成一个',
  '创建',
  '生成',
];

/** 本地标题中忽略的功能词：多字词在切分前移除，单字词按 token 过滤。 */
const MULTI_STOPWORDS = ['一个', '一份', '这个', '那个'];

/** 单字功能词（标点已被切分丢弃）。 */
const STOPWORDS = new Set(['的', '了', '和', '与', '及', '把', '被', '在', '是', '我', '你', '请']);

const QUOTE_PAIRS: Array<[string, string]> = [
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['“', '”'],
  ['‘', '’'],
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['【', '】'],
];

export interface TitleToken {
  text: string;
  cjk: boolean;
}

export function normalizePrompt(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isCjk(ch: string): boolean {
  return CJK_RE.test(ch);
}

/** 切词：CJK 每字符一个 token；其他字母数字串按空白 / 标点切分；标点丢弃。 */
export function tokenize(text: string): TitleToken[] {
  const tokens: TitleToken[] = [];
  let buf = '';
  const flush = () => {
    if (buf) {
      tokens.push({ text: buf, cjk: false });
      buf = '';
    }
  };
  for (const ch of normalizePrompt(text)) {
    if (isCjk(ch)) {
      flush();
      tokens.push({ text: ch, cjk: true });
    } else if (WORD_CHAR_RE.test(ch)) {
      buf += ch;
    } else {
      flush();
    }
  }
  flush();
  return tokens;
}

/** 词数：CJK 按字符计，其他语言按空白 / 标点分词计。 */
export function countWords(text: string): number {
  return tokenize(text).length;
}

/** CJK 相邻不加空格，其余相邻加一个空格。 */
function joinTokens(tokens: TitleToken[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const tk = tokens[i];
    if (i === 0) {
      out = tk.text;
      continue;
    }
    const prev = tokens[i - 1];
    out += prev.cjk && tk.cjk ? tk.text : ` ${tk.text}`;
  }
  return out;
}

/** 截断到 ≤ maxWords 个词且 ≤ maxChars 个字符。 */
function limitWith(text: string, maxWords: number, maxChars: number): string {
  const tokens = tokenize(text);
  const kept: TitleToken[] = [];
  let len = 0;
  for (const tk of tokens) {
    if (kept.length >= maxWords) break;
    const prev = kept[kept.length - 1];
    const sep = kept.length === 0 ? 0 : prev.cjk && tk.cjk ? 0 : 1;
    if (len + sep + tk.text.length > maxChars) break;
    kept.push(tk);
    len += sep + tk.text.length;
  }
  return joinTokens(kept);
}

/** 截断到 ≤ 9 个词且 ≤ 24 个字符。 */
export function limitTitle(text: string): string {
  return limitWith(text, MAX_TITLE_WORDS, MAX_TITLE_CHARS);
}

function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('').trim();
}

function stripLeadingFiller(text: string): string {
  let current = normalizePrompt(text);
  for (;;) {
    const filler = LEADING_FILLERS.find((f) => current.startsWith(f));
    if (!filler) return current;
    const rest = current.slice(filler.length).trim();
    if (!rest) return current;
    current = rest;
  }
}

function stripEdges(text: string): string {
  let current = normalizePrompt(text);
  for (;;) {
    const before = current;
    current = current.replace(/^[\s。.!！?？,，;；:：、\-—]+/, '').replace(/[\s。.!！?？,，;；:：、\-—]+$/, '');
    for (const [open, close] of QUOTE_PAIRS) {
      if (current.startsWith(open) && current.endsWith(close) && current.length > open.length + close.length) {
        current = current.slice(open.length, current.length - close.length).trim();
      }
    }
    if (current === before) return current;
  }
}

/**
 * 清理模型返回的标题：去「标题：」前缀、去首尾引号与标点，并做词数 / 字符数截断兜底。
 * 清理后为空字符串表示输出不可用，由调用方回退到本地规则。
 */
export function cleanTitle(raw: string): string {
  let text = normalizePrompt(raw);
  for (;;) {
    const before = text;
    text = stripEdges(text);
    text = text.replace(/^标题\s*[:：]\s*/, '').replace(/^title\s*[:：]\s*/i, '');
    if (text === before) break;
  }
  return limitTitle(text);
}

/** 本地规则标题：去客套前缀与功能词后取前 ≤ 9 个词；超长时按词数 / 字符数上限截断（不加省略号）。 */
export function localTitle(prompt: string): string {
  const normalized = normalizePrompt(prompt);
  let stripped = stripLeadingFiller(normalized);
  for (const word of MULTI_STOPWORDS) stripped = stripped.split(word).join(' ');
  const tokens = tokenize(stripped).filter((tk) => !STOPWORDS.has(tk.text));
  const full = joinTokens(tokens);
  const limited = limitTitle(full);
  if (!limited) {
    return truncateChars(normalized, MAX_TITLE_CHARS) || TITLE_PLACEHOLDER;
  }
  return limited;
}

/** 首条用户消息为长句时的占位标题（等待总结事件替换）。 */
export function provisionalTitle(prompt: string): string {
  const normalized = normalizePrompt(prompt);
  if (!normalized) return TITLE_PLACEHOLDER;
  if (countWords(normalized) <= MAX_DIRECT_WORDS) return normalized;
  return truncateChars(normalized, MAX_TITLE_CHARS);
}

/** 首条用户消息是否需要调用模型总结。 */
export function shouldSummarize(prompt: string): boolean {
  return countWords(normalizePrompt(prompt)) > MAX_DIRECT_WORDS;
}

export interface TitleResult {
  title: string;
  source: SessionTitleSource;
}

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** 本地 mock 的「模型总结」：模拟一小段延迟后按关键词规则生成标题。 */
export async function mockSummarize(prompt: string, delayMs = 300): Promise<string> {
  await sleep(delayMs);
  return localTitle(prompt);
}

export interface GenerateTitleOptions {
  /** 替换总结函数（测试或接入真实模型时注入）。 */
  summarize?: (prompt: string) => Promise<string>;
  /** mock 总结延迟（毫秒）。 */
  delayMs?: number;
}

/**
 * 生成会话标题：≤ 10 个词直接返回首条消息；> 10 个词调用总结（默认本地 mock），
 * 总结失败或结果为空时回退本地规则。
 */
export async function generateSessionTitle(
  prompt: string,
  options: GenerateTitleOptions = {},
): Promise<TitleResult> {
  const clean = normalizePrompt(prompt);
  if (!clean) return { title: TITLE_PLACEHOLDER, source: 'message' };
  if (!shouldSummarize(clean)) return { title: clean, source: 'message' };
  const summarize = options.summarize ?? ((text: string) => mockSummarize(text, options.delayMs));
  try {
    const title = cleanTitle(await summarize(clean));
    if (title) return { title, source: 'llm' };
  } catch {
    // 总结失败：走本地回退规则。
  }
  return { title: localTitle(clean), source: 'fallback' };
}
