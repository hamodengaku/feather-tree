import { describe, expect, it } from 'vitest';
import { loadUnityView } from '../src/lib/unityPages.js';
import { boot } from './fakeApi.js';

const INPUT = { session: 's1', path: 'a.prefab', staged: false } as const;

describe('Unity のビューの組み直し（決定 36）', () => {
  it('小分けを継ぎ足して全体にする', async () => {
    const { fake } = await boot();
    const result = await loadUnityView(fake.api, INPUT, new AbortController().signal);
    expect(fake.count('unity.getPage')).toBe(2);
    expect(result.ok ? result.value.nodes : null).toEqual(fake.repo('s1').unityNodes);
    expect(result.ok && 'view' in result.value).toBe(false);
  });

  it('別のファイルへ移ったら、続きを取らない', async () => {
    const { fake } = await boot();
    const abort = new AbortController();
    abort.abort();
    const result = await loadUnityView(fake.api, INPUT, abort.signal);
    expect(result.ok ? null : result.error.kind).toBe('cancelled');
    expect(fake.count('unity.getPage')).toBe(0);
  });
});
