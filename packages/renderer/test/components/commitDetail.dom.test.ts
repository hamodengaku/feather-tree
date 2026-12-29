import { afterEach, describe, expect, it } from 'vitest';
import { commit } from '../fakeApi.js';
import { settle, start, stop } from './harness.js';

/* コミットの「変更」タブの見せ方の切り替え（決定 38。panes/CommitDetailPane.svelte）。 */

afterEach(stop);

async function show(path: string) {
  const booted = await start((f) => {
    f.layout = { ...f.layout, viewMode: 'log' };
    f.repo('s1').commits = [commit('aaa1111')];
    f.repo('s1').commitFiles = ['a.ts', 'a.prefab', 'a.xlsx'].map((p) => ({ status: 'M', path: p, origPath: null }));
  });
  const { log } = booted.shell.repo;
  await log.select('aaa1111');
  log.detailTab = 'changes';
  const { default: CommitDetailPane } = await import('../../src/panes/CommitDetailPane.svelte');
  booted.tl.render(CommitDetailPane);
  await settle();
  await booted.tl.fireEvent.click(booted.tl.screen.getByRole('option', { name: new RegExp(path) }));
  await settle();
  return booted;
}

const choices = (): string[] => [...document.querySelectorAll('.choices button')].map((b) => b.textContent.trim());

describe('CommitDetailPane の見せ方', () => {
  it('ほかのファイルでは切り替えを出さない', async () => {
    await show('a.ts');
    expect(choices()).toEqual([]);
    expect(document.querySelector('.diff-side .body')).not.toBeNull();
  });

  it('Prefab は「プレーン表示 / Unity」。ステージの口は出ない。プレーン表示に替えると diff になる', async () => {
    const { tl } = await show('a.prefab');
    expect(choices()).toEqual(['プレーン表示', 'Unity']);
    expect(document.querySelector('.unity-hierarchy-pane')).not.toBeNull();

    await tl.fireEvent.click(tl.screen.getByRole('button', { name: 'プレーン表示' }));
    await settle();
    expect(document.querySelector('.unity-hierarchy-pane')).toBeNull();
    expect(document.querySelector('.diff-side .body')).not.toBeNull();
    expect(tl.screen.getByRole('button', { name: 'プレーン表示' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('Excel は「プレーン表示 / Excel」。側の見出しは親コミットとこのコミット', async () => {
    await show('a.xlsx');
    expect(choices()).toEqual(['プレーン表示', 'Excel']);
    const pane = document.querySelector('.excel-pane')?.textContent ?? '';
    expect(pane).toContain('旧版（親コミット）');
    expect(pane).toContain('新版（このコミット）');
    expect(pane).not.toContain('HEAD');
  });
});
