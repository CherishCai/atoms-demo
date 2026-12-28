import type { ComponentProps } from 'react';
import type Markdown from 'markdown-to-jsx';

/** Shared options for rendering untrusted model-generated markdown. */
export const SAFE_MARKDOWN_BASE_OPTIONS: Pick<
  NonNullable<ComponentProps<typeof Markdown>['options']>,
  'forceBlock' | 'disableParsingRawHTML'
> = {
  forceBlock: true,
  // LLM output is untrusted: never transcribe raw HTML tags into DOM elements.
  disableParsingRawHTML: true,
};
