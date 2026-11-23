import { afterEach, describe, expect, it } from 'vitest';
import { commit, entry, stash } from '../fakeApi.js';
import { MODES, type ViewMode } from '../../src/state/modes.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * アプリ全体（App.svelte）。見るのは R8 の完了条件「全ペインがモード切替で破棄されても状態を失わない」を、
 * 実物のペインの入れ替え（App.svelte のモードの分岐）で確かめること。
 *
 * 差分 → コミットログ と替えると、作業ツリーペインは破棄される（frame が worktree → stacked）。
 * 戻ったときに作り直されたペインが、前と同じ行を選んでいることを見る。逆向き（コミットログ・Stash 解放の選択）も同じ。
 *
 * 起動（shell.initialize）は App.svelte 自身が行うので、ここでは起動しない。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show() {
  const booted = await start(
    (f) => {
      const repo = f.repo('s1');
      repo.changes = [entry('src/a.ts'), entry('src/b.ts'), entry('src/c.ts')];
      repo.commits = [commit('aaaa1111', { subject: '新しい変更', parents: ['bbbb2222'] }), commit('bbbb2222', { subject: '古い変更' })];
      repo.stashes = [stash(0), stash(1)];
    },
    { initialize: false },
  );
  tl = booted.tl;
  const { default: App } = await import('../../src/App.svelte');
  tl.render(App);
  await settle();
  return booted;
}

async function enter(mode: ViewMode): Promise<void> {
  const title = MODES.find((m) => m.id === mode)?.title ?? '';
  await tl.fireEvent.click(tl.screen.getByTitle(title));
  await settle();
}

function optionIn(listName: string, text: string): HTMLElement {
  const found = tl
    .within(tl.screen.getByRole('listbox', { name: listName }))
    .getAllByRole('option')
    .find((el) => el.textContent?.includes(text) === true);
  if (found === undefined) throw new Error(`行が無い: ${listName} / ${text}`);
  return found;
}

describe('App', () => {
  it('差分 → コミットログ → 差分 と替えても、作業ツリーの選択と複数選択が残る', async () => {
    await show();
    await tl.waitFor(() => optionIn('changes', 'b.ts'));

    await tl.fireEvent.click(optionIn('changes', 'b.ts'));
    await tl.fireEvent.click(optionIn('changes', 'c.ts'), { ctrlKey: true });
    await settle();

    await enter('log');
    // 作業ツリーペインは破棄されている
    await tl.waitFor(() => expect(tl.screen.queryByRole('listbox', { name: 'changes' })).toBeNull());
    await tl.waitFor(() => optionIn('コミット', '新しい変更'));

    await enter('diff');
    await tl.waitFor(() => expect(optionIn('changes', 'b.ts').getAttribute('aria-selected')).toBe('true'));
    expect(optionIn('changes', 'a.ts').getAttribute('aria-selected')).toBe('false');
    expect(optionIn('changes', 'b.ts').classList.contains('multi-selected')).toBe(true);
    expect(optionIn('changes', 'c.ts').classList.contains('multi-selected')).toBe(true);
  });

  it('コミットログ → 差分 → コミットログ と替えても、選んだコミットが残る。Stash 解放の選択も同じ', async () => {
    await show();
    await enter('log');
    await tl.waitFor(() => optionIn('コミット', '古い変更'));
    await tl.fireEvent.click(optionIn('コミット', '古い変更'));
    await settle();

    await enter('stash-list');
    await tl.waitFor(() => optionIn('stash の一覧', 'stash@{1}'));
    await tl.fireEvent.click(optionIn('stash の一覧', 'stash@{1}'));
    await settle();

    await enter('diff');
    await tl.waitFor(() => expect(tl.screen.queryByRole('listbox', { name: 'コミット' })).toBeNull());

    await enter('log');
    await tl.waitFor(() => expect(optionIn('コミット', '古い変更').getAttribute('aria-selected')).toBe('true'));
    expect(optionIn('コミット', '新しい変更').getAttribute('aria-selected')).toBe('false');

    await enter('stash-list');
    await tl.waitFor(() => expect(optionIn('stash の一覧', 'stash@{1}').getAttribute('aria-selected')).toBe('true'));
    expect(optionIn('stash の一覧', 'stash@{0}').getAttribute('aria-selected')).toBe('false');
  });
});
