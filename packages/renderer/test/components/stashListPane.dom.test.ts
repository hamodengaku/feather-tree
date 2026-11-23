import { afterEach, describe, expect, it } from 'vitest';
import { stash, stashOid } from '../fakeApi.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * Stash 解放モードの一覧（panes/StashListPane.svelte）。見るのは、一覧の描画と選択、
 * そして**ペインを破棄して作り直しても選んだ stash が残る**こと（選択は状態層の StashStore が持つ）。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show(setup = true) {
  const booted = await start((f) => {
    f.layout = { ...f.layout, viewMode: 'stash-list' };
    if (setup) f.repo('s1').stashes = [stash(0, { message: 'On main: 作業中のメモ' }), stash(1), stash(2)];
  });
  tl = booted.tl;
  const { default: StashListPane } = await import('../../src/panes/StashListPane.svelte');
  const result = tl.render(StashListPane);
  await settle();
  return { ...booted, ...result, StashListPane };
}

function rows(): HTMLElement[] {
  return tl.within(tl.screen.getByRole('listbox', { name: 'stash の一覧' })).getAllByRole('option');
}

function rowOf(ref: string): HTMLElement {
  const found = rows().find((el) => el.querySelector('.ref')?.textContent === ref);
  if (found === undefined) throw new Error('行が無い: ' + ref);
  return found;
}

describe('StashListPane', () => {
  it('stash を番号・前置き・本文とともに並べ、件数を出す', async () => {
    await show();
    await tl.waitFor(() => expect(rows()).toHaveLength(3));
    expect(rowOf('stash@{0}').textContent).toContain('On main:');
    expect(rowOf('stash@{0}').textContent).toContain('作業中のメモ');
    expect(tl.screen.getByText(/3 件/)).toBeTruthy();
  });

  it('0 件なら、保存のしかたの案内を出す', async () => {
    await show(false);
    await tl.waitFor(() => expect(tl.screen.getByText(/stash はありません。/)).toBeTruthy());
    expect(tl.screen.queryByRole('listbox', { name: 'stash の一覧' })).toBeNull();
  });

  it('行を押すとその stash が選ばれ、中身を取りに行く', async () => {
    const { shell, fake } = await show();
    await tl.waitFor(() => rowOf('stash@{1}'));

    await tl.fireEvent.click(rowOf('stash@{1}'));
    await settle();

    expect(shell.repo.stash.selected).toBe(stashOid(1));
    expect(rowOf('stash@{1}').getAttribute('aria-selected')).toBe('true');
    expect(rowOf('stash@{0}').getAttribute('aria-selected')).toBe('false');
    expect(fake.count('stash.files')).toBeGreaterThan(0);
  });

  it('ペインを破棄して作り直しても、選んだ stash が選ばれたまま', async () => {
    const { unmount, StashListPane, fake } = await show();
    await tl.waitFor(() => rowOf('stash@{2}'));
    await tl.fireEvent.click(rowOf('stash@{2}'));
    await settle();
    const lists = fake.count('stash.list');

    unmount();
    expect(tl.screen.queryByRole('listbox', { name: 'stash の一覧' })).toBeNull();
    tl.render(StashListPane);
    await settle();

    await tl.waitFor(() => expect(rowOf('stash@{2}').getAttribute('aria-selected')).toBe('true'));
    expect(rowOf('stash@{0}').getAttribute('aria-selected')).toBe('false');
    // 作り直しただけでは一覧を取り直さない（取得済みならそのまま見せる約束）
    expect(fake.count('stash.list')).toBe(lists);
  });
});
