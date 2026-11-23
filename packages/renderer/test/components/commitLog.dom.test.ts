import { afterEach, describe, expect, it } from 'vitest';
import { commit } from '../fakeApi.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * コミットログモードの一覧（panes/CommitLogPane.svelte）と詳細（panes/CommitDetailPane.svelte）。
 * 見るのは、一覧の描画・行を選ぶと詳細が出ること、そして**ペインを破棄して作り直しても選んだコミットが残る**こと
 * （選択は状態層の LogStore が持つ。docs/08-refactor-plan.md R6）。
 *
 * 詳細ペインの中の作りは変わりうるので、見えるもの（文字・role・押した結果）だけで確かめる。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show() {
  const booted = await start((f) => {
    f.layout = { ...f.layout, viewMode: 'log' };
    f.repo('s1').commits = [
      commit('aaaa1111', { subject: '一番新しい変更', parents: ['bbbb2222'] }),
      commit('bbbb2222', { subject: '真ん中の変更', parents: ['cccc3333'], body: '本文の 1 行目' }),
      commit('cccc3333', { subject: '最初のコミット' }),
    ];
  });
  tl = booted.tl;
  const { default: CommitLogPane } = await import('../../src/panes/CommitLogPane.svelte');
  const { default: CommitDetailPane } = await import('../../src/panes/CommitDetailPane.svelte');
  const list = tl.render(CommitLogPane);
  const detail = tl.render(CommitDetailPane);
  await settle();
  return { ...booted, list, detail, CommitLogPane, CommitDetailPane };
}

function rows(): HTMLElement[] {
  return tl.within(tl.screen.getByRole('listbox', { name: 'コミット' })).getAllByRole('option');
}

function rowOf(subject: string): HTMLElement {
  const found = rows().find((el) => el.textContent?.includes(subject) === true);
  if (found === undefined) throw new Error('行が無い: ' + subject);
  return found;
}

describe('コミットログ', () => {
  it('一覧に件名・短いハッシュ・件数を出す。選ぶまで詳細は案内だけ', async () => {
    await show();
    await tl.waitFor(() => expect(rows()).toHaveLength(3));
    expect(rowOf('真ん中の変更').textContent).toContain('bbbb222');
    expect(tl.screen.getByText(/3 件/)).toBeTruthy();
    expect(tl.screen.getByText('コミットを選択すると詳細を表示します。')).toBeTruthy();
  });

  it('行を選ぶとその行が選ばれ、詳細に件名・本文・ハッシュが出る', async () => {
    const { fake } = await show();
    await tl.waitFor(() => rowOf('真ん中の変更'));

    await tl.fireEvent.click(rowOf('真ん中の変更'));
    await settle();

    expect(rowOf('真ん中の変更').getAttribute('aria-selected')).toBe('true');
    expect(rowOf('最初のコミット').getAttribute('aria-selected')).toBe('false');
    await tl.waitFor(() => expect(tl.screen.getByRole('heading', { name: '真ん中の変更' })).toBeTruthy());
    expect(tl.screen.getByText('本文の 1 行目')).toBeTruthy();
    expect(tl.screen.getByText('bbbb2222')).toBeTruthy();
    expect(fake.last('log.commitFiles')).toMatchObject({ session: 's1' });
  });

  it('一覧と詳細を破棄して作り直しても、選んだコミットが選ばれたまま詳細に出る', async () => {
    const { list, detail, CommitLogPane, CommitDetailPane, shell } = await show();
    await tl.waitFor(() => rowOf('最初のコミット'));
    await tl.fireEvent.click(rowOf('最初のコミット'));
    await settle();
    await tl.waitFor(() => tl.screen.getByRole('heading', { name: '最初のコミット' }));

    list.unmount();
    detail.unmount();
    expect(tl.screen.queryByRole('listbox', { name: 'コミット' })).toBeNull();
    tl.render(CommitLogPane);
    tl.render(CommitDetailPane);
    await settle();

    await tl.waitFor(() => expect(rowOf('最初のコミット').getAttribute('aria-selected')).toBe('true'));
    expect(tl.screen.getByRole('heading', { name: '最初のコミット' })).toBeTruthy();
    expect(shell.repo.log.selectedCommit).toBe('cccc3333');
  });
});
