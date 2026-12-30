import type {
  FileArtifact,
  Message,
  SearchFileHit,
  SearchMessageHit,
  SearchResponse,
  Session,
  WorkspaceState,
} from './types';
import { compareIsoDesc, compareNumberDesc } from './sort';

/** 本地搜索单类结果（消息 / 文件各自）默认条数上限。 */
export const LOCAL_SEARCH_DEFAULT_LIMIT = 10;
/** 本地搜索单类结果最大条数上限。 */
export const LOCAL_SEARCH_MAX_LIMIT = 50;
/** 命中片段前后各保留的上下文字符数（与后端搜索一致）。 */
export const LOCAL_SEARCH_SNIPPET_CONTEXT_CHARS = 60;

export type LocalSearchState = Pick<WorkspaceState, 'sessions' | 'messages' | 'files'>;

/** 仅转换 ASCII A-Z，与远端 SQLite `LIKE` / `find_match_char_range` 的大小写语义保持一致。 */
function foldAsciiUnit(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

/** 将查询按 UTF-16 码元预折叠一次，供所有命中扫描复用（ASCII 折叠不改变长度）。 */
function foldedNeedleUnits(query: string): number[] {
  const units = new Array<number>(query.length);
  for (let i = 0; i < query.length; i += 1) units[i] = foldAsciiUnit(query.charCodeAt(i));
  return units;
}

/**
 * 在内容中单遍定位首个 ASCII 大小写不敏感匹配的 UTF-16 码元区间 [start, end)。
 * 直接按码元折叠比较，无需为每条内容构造小写副本；非 ASCII 码元原样比较。
 */
function findAsciiMatch(content: string, needle: number[]): [number, number] | null {
  const needleLength = needle.length;
  if (needleLength === 0 || needleLength > content.length) return null;
  const first = needle[0];
  const limit = content.length - needleLength;
  for (let start = 0; start <= limit; start += 1) {
    if (foldAsciiUnit(content.charCodeAt(start)) !== first) continue;
    let offset = 1;
    while (
      offset < needleLength &&
      foldAsciiUnit(content.charCodeAt(start + offset)) === needle[offset]
    ) {
      offset += 1;
    }
    if (offset === needleLength) return [start, start + needleLength];
  }
  return null;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 从已定位的匹配区间向前 / 后各扩展最多 60 个 Unicode 码点（不拆分代理对）生成片段；
 * 换行 / 制表符折叠为空格，截断处追加省略号。
 */
function snippetAroundMatch(content: string, matchStart: number, matchEnd: number): string {
  let start = matchStart;
  let before = 0;
  while (start > 0 && before < LOCAL_SEARCH_SNIPPET_CONTEXT_CHARS) {
    start -= 1;
    if (
      start > 0 &&
      isLowSurrogate(content.charCodeAt(start)) &&
      isHighSurrogate(content.charCodeAt(start - 1))
    ) {
      start -= 1;
    }
    before += 1;
  }
  let end = matchEnd;
  let after = 0;
  while (end < content.length && after < LOCAL_SEARCH_SNIPPET_CONTEXT_CHARS) {
    const code = content.charCodeAt(end);
    end +=
      isHighSurrogate(code) &&
      end + 1 < content.length &&
      isLowSurrogate(content.charCodeAt(end + 1))
        ? 2
        : 1;
    after += 1;
  }
  let snippet = content.slice(start, end).replace(/[\n\r\t]/g, ' ');
  if (start > 0) snippet = `…${snippet}`;
  if (end < content.length) snippet = `${snippet}…`;
  return snippet.trim();
}

/** 单遍完成匹配与片段生成；未命中返回 null。 */
function matchAndSnippet(content: string, needle: number[]): string | null {
  const range = findAsciiMatch(content, needle);
  if (!range) return null;
  return snippetAroundMatch(content, range[0], range[1]);
}

/**
 * 生成命中上下文片段：保留命中词原始大小写，前后各最多 60 个字符，截断处追加省略号；
 * 换行 / 制表符折叠为空格，便于单行展示。
 */
export function buildLocalSearchSnippet(content: string, query: string): string {
  return matchAndSnippet(content, foldedNeedleUnits(query)) ?? snippetAroundMatch(content, 0, 0);
}

interface SearchableData {
  sessions: Session[];
  messages: Message[];
  files: FileArtifact[];
}

/**
 * 本地演示模式跨会话搜索：在当前工作区状态中按 ASCII 大小写不敏感子串匹配消息正文与文件正文，
 * 返回与远端 `/api/search` 兼容的 `SearchResponse` 结构（支持 limit）。
 * 排序与远端保持一致：消息按 created_at DESC, seq DESC；文件按 created_at DESC 后以 path 升序作确定性兜底
 * （远端以 rowid DESC 兜底，本地无 rowid，同时间文件顺序按 path 明确约定）。
 */
export function searchLocalWorkspace(
  state: SearchableData,
  query: string,
  limit: number = LOCAL_SEARCH_DEFAULT_LIMIT,
): SearchResponse {
  const trimmed = query.trim();
  if (!trimmed) return { query: '', messages: [], files: [] };
  const max = Math.min(
    LOCAL_SEARCH_MAX_LIMIT,
    Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : LOCAL_SEARCH_DEFAULT_LIMIT),
  );
  const needle = foldedNeedleUnits(trimmed);
  const sessionTitles = new Map<string, string>();
  for (const session of state.sessions) sessionTitles.set(session.id, session.title);
  const titleFor = (sessionId: string) => sessionTitles.get(sessionId) ?? '';

  const messageHits: Array<{ message: Message; snippet: string }> = [];
  for (const message of state.messages) {
    const snippet = matchAndSnippet(message.content, needle);
    if (snippet !== null) messageHits.push({ message, snippet });
  }
  messageHits.sort(
    (a, b) =>
      compareIsoDesc(a.message.created_at, b.message.created_at) ||
      compareNumberDesc(a.message.seq, b.message.seq),
  );
  const messages: SearchMessageHit[] = messageHits.slice(0, max).map(({ message, snippet }) => ({
    session_id: message.session_id,
    session_title: titleFor(message.session_id),
    message_id: message.id,
    role: message.role,
    snippet,
    created_at: message.created_at,
  }));

  const fileHits: Array<{ file: FileArtifact; snippet: string }> = [];
  for (const file of state.files) {
    const snippet = matchAndSnippet(file.content, needle);
    if (snippet !== null) fileHits.push({ file, snippet });
  }
  fileHits.sort(
    (a, b) =>
      compareIsoDesc(a.file.created_at, b.file.created_at) ||
      a.file.path.localeCompare(b.file.path),
  );
  const files: SearchFileHit[] = fileHits.slice(0, max).map(({ file, snippet }) => ({
    session_id: file.session_id,
    session_title: titleFor(file.session_id),
    file_id: file.id,
    path: file.path,
    snippet,
  }));

  return { query: trimmed, messages, files };
}
