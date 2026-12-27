import Markdown from 'markdown-to-jsx';

interface MarkdownPreviewProps {
  content: string;
}

/** Rendered markdown preview for deliverable markdown files. */
export function MarkdownPreview({ content }: MarkdownPreviewProps) {
  return (
    <div className="prose-code mx-auto max-w-[760px] px-5 py-4 text-[13.5px] leading-[1.8] text-[#dcdcdc]">
      {content ? (
        <Markdown
          options={{
            forceBlock: true,
            disableParsingRawHTML: true,
            overrides: {
              h1: { component: 'h1', props: { className: 'mb-2 mt-1 text-[20px] font-bold text-white' } },
              h2: { component: 'h2', props: { className: 'mb-1.5 mt-4 text-[16px] font-bold text-[#dcdcaa]' } },
              h3: { component: 'h3', props: { className: 'mb-1 mt-3 text-[14px] font-semibold text-[#9cdcfe]' } },
              p: { component: 'p', props: { className: 'my-1.5 text-[#d4d4d4]' } },
              ul: { component: 'ul', props: { className: 'my-1.5 list-disc space-y-1 pl-5' } },
              ol: { component: 'ol', props: { className: 'my-1.5 list-decimal space-y-1 pl-5' } },
              li: { component: 'li', props: { className: 'leading-[1.7]' } },
              strong: { component: 'strong', props: { className: 'font-semibold text-white' } },
              code: {
                component: 'code',
                props: { className: 'rounded bg-white/10 px-1 py-0.5 font-mono-num text-[12px] text-[#ce9178]' },
              },
              pre: { component: 'pre', props: { className: 'my-2 overflow-x-auto rounded-lg bg-black/40 p-3 font-mono-num text-[12px]' } },
              table: { component: 'table', props: { className: 'my-2 w-full border-collapse text-[12.5px]' } },
              th: {
                component: 'th',
                props: { className: 'border border-white/10 bg-white/[0.06] px-2 py-1 text-left font-semibold text-white' },
              },
              td: { component: 'td', props: { className: 'border border-white/10 px-2 py-1' } },
              blockquote: { component: 'blockquote', props: { className: 'border-l-2 border-white/20 pl-3 text-[#9d9d9d]' } },
            },
          }}
        >
          {content}
        </Markdown>
      ) : (
        <p className="text-[13px] text-[#9d9d9d]">正在写入文件…</p>
      )}
    </div>
  );
}
