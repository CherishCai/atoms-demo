import { memo, useMemo } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import Markdown from 'markdown-to-jsx';
import { languageLabel, normalizeLanguage, TOKEN_COLORS, tokenizeLine } from '@/lib/highlight';
import { SafeLink } from '@/lib/markdown';
import { SAFE_MARKDOWN_BASE_OPTIONS } from '@/lib/markdownOptions';
import { cn } from '@/lib/utils';
import { useCopyState } from './useCopyState';

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return collectText(props?.children);
  }
  return '';
}

function findLanguage(node: ReactNode): string {
  if (Array.isArray(node)) {
    for (const child of node) {
      const lang = findLanguage(child);
      if (lang) return lang;
    }
    return '';
  }
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { className?: string; children?: ReactNode } }).props;
    const match = /(?:^|\s)(?:lang|language)-([\w+#.-]+)/.exec(props?.className ?? '');
    if (match) return normalizeLanguage(match[1]);
    return findLanguage(props?.children);
  }
  return '';
}

/** Fenced code block with per-language syntax highlighting and copy action. */
const CodeBlock = memo(function CodeBlock({ language, code }: { language: string; code: string }) {
  const { copied, copy } = useCopyState();
  const lines = useMemo(() => code.replace(/\n$/, '').split('\n'), [code]);
  const highlighted = useMemo(
    () => lines.map((line) => (line ? tokenizeLine(line, language) : null)),
    [lines, language],
  );
  return (
    <div
      className="my-2 overflow-hidden rounded-[12px] border border-line bg-[#1e1e1e]"
      data-testid="code-block"
      data-language={language}
    >
      <div className="flex items-center justify-between border-b border-black/40 bg-[#252526] px-3 py-1.5">
        <span className="font-mono-num text-[11px] font-medium text-[#c5c5c5]">
          {languageLabel(language)}
        </span>
        <button
          type="button"
          onClick={() => void copy(code)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
          aria-label="复制代码"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[#4ec9b0]" aria-hidden />
          ) : (
            <Copy className="h-3 w-3" aria-hidden />
          )}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="scroll-dark overflow-x-auto px-3 py-2.5 font-mono-num text-[12.5px] leading-[1.65] text-[#d4d4d4]">
        <code>
          {lines.map((line, i) => {
            const tokens = highlighted[i];
            return (
              <span key={i} className="block whitespace-pre">
                {line && tokens ? (
                  tokens.map((tok, j) => (
                    <span key={j} style={{ color: TOKEN_COLORS[tok.kind] }}>
                      {tok.text}
                    </span>
                  ))
                ) : (
                  '\u00a0'
                )}
              </span>
            );
          })}
        </code>
      </pre>
    </div>
  );
});

function PreBlock({ children }: { children?: ReactNode }) {
  const language = findLanguage(children) || 'text';
  const code = collectText(children);
  return <CodeBlock language={language} code={code} />;
}

function InlineCode({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <code
      className={cn(
        'rounded bg-secondary px-1 py-0.5 font-mono-num text-[12.5px]',
        className,
      )}
    >
      {children}
    </code>
  );
}

/**
 * Hoisted markdown overrides: keeping the options object referentially stable lets
 * markdown-to-jsx reuse its internal parse memo when the content has not changed.
 */
const MARKDOWN_OPTIONS: ComponentProps<typeof Markdown>['options'] = {
  ...SAFE_MARKDOWN_BASE_OPTIONS,
  overrides: {
    p: { component: 'p', props: { className: 'whitespace-pre-wrap break-words [&:not(:first-child)]:mt-2' } },
    ol: { component: 'ol', props: { className: 'my-2 list-decimal space-y-1 pl-5' } },
    ul: { component: 'ul', props: { className: 'my-2 list-disc space-y-1 pl-5' } },
    li: { component: 'li', props: { className: 'leading-[1.7]' } },
    strong: { component: 'strong', props: { className: 'font-semibold text-ink' } },
    code: { component: InlineCode },
    pre: { component: PreBlock },
    a: { component: SafeLink, props: { className: 'text-brand underline underline-offset-2' } },
  },
};

interface MarkdownContentProps {
  content: string;
  /** While the message is still streaming, skip full markdown parsing / highlighting. */
  streaming?: boolean;
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  streaming = false,
}: MarkdownContentProps) {
  if (streaming) {
    return (
      <div className="whitespace-pre-wrap break-words" data-streaming="true">
        {content}
      </div>
    );
  }
  return (
    <Markdown options={MARKDOWN_OPTIONS}>
      {content}
    </Markdown>
  );
});
