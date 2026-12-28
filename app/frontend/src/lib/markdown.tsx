import type { ReactNode } from 'react';

const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const EXTERNAL_LINK_PROTOCOLS = new Set(['http:', 'https:']);

/** Decode the entity forms that could disguise a URL protocol in markdown targets. */
function decodeUrlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    })
    .replace(/&#(\d+);?/g, (match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    })
    .replace(/&(colon|tab|newline);/gi, (match, name: string) => {
      switch (name.toLowerCase()) {
        case 'colon':
          return ':';
        case 'tab':
          return '\t';
        case 'newline':
          return '\n';
        default:
          return match;
      }
    });
}

/** Strip whitespace, control, and zero-width characters the way URL parsers ignore them. */
function stripLinkControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    const isAsciiControlOrSpace = code <= 0x20 || (code >= 0x7f && code <= 0x9f);
    const isZeroWidthOrBidi =
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      code === 0x2060 ||
      code === 0xfeff;
    if (!isAsciiControlOrSpace && !isZeroWidthOrBidi) out += ch;
  }
  return out;
}

/**
 * Validate a markdown link destination. Returns `null` when the target uses an
 * unsafe protocol (or is empty), otherwise the href plus whether it is external.
 */
function resolveSafeHref(rawHref: unknown): { href: string; external: boolean } | null {
  if (typeof rawHref !== 'string') return null;
  const href = rawHref.trim();
  if (!href) return null;

  // Browsers ignore ASCII whitespace/control characters inside a scheme, so
  // normalize the same way before inspecting the protocol.
  const canonical = stripLinkControlChars(decodeUrlEntities(href)).toLowerCase();
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/.exec(canonical);

  if (schemeMatch) {
    const scheme = `${schemeMatch[1]}:`;
    if (!SAFE_LINK_PROTOCOLS.has(scheme)) return null;
    return { href, external: EXTERNAL_LINK_PROTOCOLS.has(scheme) };
  }

  // No scheme: relative URL (`/path`, `./x`, `#anchor`, `?q`) or protocol-relative (`//host`).
  return { href, external: canonical.startsWith('//') };
}

export interface SafeLinkProps {
  href?: string;
  className?: string;
  title?: string;
  children?: ReactNode;
}

export function SafeLink({ href, className, title, children }: SafeLinkProps) {
  const safe = resolveSafeHref(href);
  if (!safe) {
    // Render inert text for unsafe protocols (`javascript:`, `data:`, `vbscript:`, ...).
    return (
      <a className={className} title={title}>
        {children}
      </a>
    );
  }
  return (
    <a
      href={safe.href}
      className={className}
      title={title}
      {...(safe.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    >
      {children}
    </a>
  );
}
