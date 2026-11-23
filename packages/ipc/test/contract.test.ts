import { describe, expect, it } from 'vitest';
import { fail, ok } from '../src/index.js';

describe('IPC 契約', () => {
  it('Result のヘルパが判別可能な形を返す', () => {
    const good = ok(1);
    const bad = fail({ kind: 'internal', message: 'x' });
    expect(good.ok).toBe(true);
    expect(bad.ok).toBe(false);
  });
});
