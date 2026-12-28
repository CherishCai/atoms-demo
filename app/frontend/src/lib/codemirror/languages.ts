import type { Extension } from '@codemirror/state';
import { StreamLanguage } from '@codemirror/language';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { sql } from '@codemirror/lang-sql';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { normalizeLanguage } from '@/lib/highlight';

/**
 * Maps the code panel's canonical language names (and aliases via `normalizeLanguage`)
 * to official CodeMirror 6 language packages, falling back to legacy stream modes for
 * languages without an official package (Shell / TOML / YAML).
 */
export function languageExtension(rawLanguage?: string): Extension {
  const language = normalizeLanguage(rawLanguage);
  switch (language) {
    case 'rust':
      return rust();
    case 'typescript':
      return javascript({ typescript: true, jsx: true });
    case 'javascript':
      return javascript({ jsx: true });
    case 'json':
      return json();
    case 'markdown':
      return markdown();
    case 'html':
      return html();
    case 'css':
      return css();
    case 'python':
      return python();
    case 'shell':
      return StreamLanguage.define(shell);
    case 'sql':
      return sql();
    case 'toml':
      return StreamLanguage.define(toml);
    case 'yaml':
      return StreamLanguage.define(yaml);
    default:
      // Plain text and unknown languages stay readable without a parser.
      return [];
  }
}
