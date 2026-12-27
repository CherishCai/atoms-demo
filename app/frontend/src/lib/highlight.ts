import { tokenizeLine as tokenizeLineUncached, type Token } from './highlight/index';

export * from './highlight/index';

/** Upper bound for the shared per-line token cache (keeps streaming sessions bounded). */
const MAX_TOKEN_CACHE_ENTRIES = 4000;

const tokenCache = new Map<string, Token[]>();

/**
 * Tokenizes one line, reusing a bounded LRU cache so repeated renders / streaming deltas
 * (which re-tokenize the whole file every tick) do not redo work for unchanged lines.
 */
export function tokenizeLine(line: string, language: string): Token[] {
  if (!line) return [{ text: '', kind: 'plain' }];
  const key = `${language}\u0000${line}`;
  const cached = tokenCache.get(key);
  if (cached) {
    // Refresh recency for LRU eviction.
    tokenCache.delete(key);
    tokenCache.set(key, cached);
    return cached;
  }
  const tokens = tokenizeLineUncached(line, language);
  tokenCache.set(key, tokens);
  if (tokenCache.size > MAX_TOKEN_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  return tokens;
}
