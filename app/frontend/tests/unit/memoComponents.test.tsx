import { describe, expect, it } from 'vitest';
import { CodePanel } from '@/components/panel/CodePanel';
import { InfoPanel } from '@/components/panel/InfoPanel';
import { SessionComposer } from '@/pages/session/SessionComposer';

const REACT_MEMO = Symbol.for('react.memo');

describe('session page heavy components', () => {
  it('wraps CodePanel, InfoPanel and SessionComposer in React.memo', () => {
    for (const component of [CodePanel, InfoPanel, SessionComposer]) {
      expect((component as unknown as { $$typeof: symbol }).$$typeof).toBe(REACT_MEMO);
    }
  });
});
