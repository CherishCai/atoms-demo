import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarkdownContent } from '@/components/chat/message/MarkdownContent';
import { MarkdownPreview } from '@/components/panel/code/MarkdownPreview';

function renderMarkdown(content: string) {
  return render(<MarkdownContent content={content} />);
}

describe('MarkdownContent security', () => {
  it('does not render raw HTML as DOM elements', () => {
    const { container } = renderMarkdown(
      [
        'hello',
        '',
        '<script>window.__markdownXss = true</script>',
        '',
        '<img src="x" onerror="window.__markdownXss = true" />',
        '',
        '<div onclick="window.__markdownXss = true">raw</div>',
      ].join('\n'),
    );

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[onclick]')).toBeNull();
    expect((window as unknown as { __markdownXss?: boolean }).__markdownXss).toBeUndefined();
    expect(container.textContent).toContain('hello');
  });

  const unsafeLinks = [
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '[x](vbscript:msgbox(1))',
    '[x](< javascript:alert(1)>)',
    '[x](<java\tscript:alert(1)>)',
    '[x](<\u0001javascript:alert(1)>)',
    '[x](java&#115;cript:alert(1))',
    '[x](&#106;avascript:alert(1))',
  ];

  it.each(unsafeLinks)('never emits an unsafe href for %s', (markdown) => {
    const { container } = renderMarkdown(markdown);
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.length).toBeGreaterThan(0);

    for (const link of links) {
      const href = Array.from(link.getAttribute('href') ?? '')
        .filter((ch) => {
          const code = ch.charCodeAt(0);
          return code > 0x20 && code !== 0x7f;
        })
        .join('')
        .toLowerCase();
      expect(href.startsWith('javascript:')).toBe(false);
      expect(href.startsWith('data:')).toBe(false);
      expect(href.startsWith('vbscript:')).toBe(false);
      expect(link).not.toHaveAttribute('href');
    }
  });

  it('renders the visible text of a javascript link as inert content', () => {
    renderMarkdown('[click me](javascript:alert(1))');
    expect(screen.getByText('click me')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'click me' })).not.toBeInTheDocument();
  });

  it('renders safe external links with target and rel while preserving styling', () => {
    renderMarkdown('[docs](https://example.com/path?q=1)');
    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('href', 'https://example.com/path?q=1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveClass('text-brand', 'underline', 'underline-offset-2');
  });

  it('renders mailto and relative links', () => {
    renderMarkdown('[mail](mailto:dev@example.com) [rel](/docs/readme) [anchor](#intro)');
    expect(screen.getByRole('link', { name: 'mail' })).toHaveAttribute(
      'href',
      'mailto:dev@example.com',
    );
    const relative = screen.getByRole('link', { name: 'rel' });
    expect(relative).toHaveAttribute('href', '/docs/readme');
    expect(relative).not.toHaveAttribute('target');
    expect(screen.getByRole('link', { name: 'anchor' })).toHaveAttribute('href', '#intro');
  });

  it('renders markdown and highlighted code while the message is still streaming', () => {
    const { rerender } = renderMarkdown('```ts\nconst answer = 42;');
    const block = screen.getByTestId('code-block');
    expect(block).toHaveAttribute('data-language', 'typescript');
    expect(block.textContent).toContain('const answer = 42;');
    expect(block.querySelector('span[style]')).not.toBeNull();

    rerender(<MarkdownContent content="**still streaming**" />);
    expect(screen.getByText('still streaming', { selector: 'strong' })).toBeInTheDocument();
  });
});

describe('MarkdownPreview security', () => {
  it('does not render raw HTML tags from markdown files', () => {
    const { container } = render(
      <MarkdownPreview
        content={'# Title\n\n<img src="x" onerror="window.__previewXss = true" />\n\n<script>window.__previewXss = true</script>'}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();
  });

  const unsafePreviewLinks = [
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '[x](vbscript:msgbox(1))',
    '[x](< javascript:alert(1)>)',
    '[x](<java\tscript:alert(1)>)',
    '[x](&#106;avascript:alert(1))',
  ];

  it.each(unsafePreviewLinks)('never emits an unsafe href for %s', (markdown) => {
    const { container } = render(<MarkdownPreview content={markdown} />);
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.length).toBeGreaterThan(0);

    for (const link of links) {
      const href = Array.from(link.getAttribute('href') ?? '')
        .filter((ch) => {
          const code = ch.charCodeAt(0);
          return code > 0x20 && code !== 0x7f;
        })
        .join('')
        .toLowerCase();
      expect(href.startsWith('javascript:')).toBe(false);
      expect(href.startsWith('data:')).toBe(false);
      expect(href.startsWith('vbscript:')).toBe(false);
      expect(link).not.toHaveAttribute('href');
    }
  });

  it('renders the visible text of a javascript link as inert content', () => {
    render(<MarkdownPreview content={'[click me](javascript:alert(1))'} />);
    expect(screen.getByText('click me')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'click me' })).not.toBeInTheDocument();
  });

  it('keeps https, mailto and relative links in the preview', () => {
    render(
      <MarkdownPreview content={'[docs](https://example.com/docs) [mail](mailto:dev@example.com) [rel](/docs/readme)'} />,
    );
    const external = screen.getByRole('link', { name: 'docs' });
    expect(external).toHaveAttribute('href', 'https://example.com/docs');
    expect(external).toHaveAttribute('target', '_blank');
    expect(external).toHaveAttribute('rel', 'noopener noreferrer');

    const mail = screen.getByRole('link', { name: 'mail' });
    expect(mail).toHaveAttribute('href', 'mailto:dev@example.com');
    expect(mail).not.toHaveAttribute('target');

    const relative = screen.getByRole('link', { name: 'rel' });
    expect(relative).toHaveAttribute('href', '/docs/readme');
    expect(relative).not.toHaveAttribute('target');
  });

  it('renders a lightweight plain-text fallback while streaming', () => {
    const content = '# 标题\n\n**写入中**';
    const { container, rerender } = render(<MarkdownPreview content={content} streaming />);
    expect(container.querySelector('[data-streaming="true"]')).not.toBeNull();
    expect(screen.getByTestId('markdown-preview-streaming')).toHaveTextContent('**写入中**');
    expect(screen.queryByRole('heading', { name: '标题' })).not.toBeInTheDocument();

    rerender(<MarkdownPreview content={content} />);
    expect(container.querySelector('[data-streaming="true"]')).toBeNull();
    expect(screen.getByRole('heading', { name: '标题' })).toBeInTheDocument();
  });
});
