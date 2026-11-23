import { afterEach, describe, expect, it } from 'vitest';
import { entry } from '../fakeApi.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * 作業ツリーペイン（panes/WorkingTreePane.svelte）。見るのは、一覧の描画・行を押したときの選択・
 * ステージ／アンステージの口、そして**ペインを破棄して作り直しても選択と複数選択が残る**こと
 * （状態は部品ではなく状態層の WorktreeStore が持つ。docs/08-refactor-plan.md R6）。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show() {
  const booted = await start((f) => {
    const repo = f.repo('s1');
    repo.staged = [entry('docs/readme.md', { staged: 'M', worktree: '.' })];
    repo.changes = [entry('src/a.ts'), entry('src/b.ts'), entry('src/c.ts'), entry('new.txt', { kind: 'untracked', staged: '?', worktree: '?' })];
  });
  const { default: WorkingTreePane } = await import('../../src/panes/WorkingTreePane.svelte');
  tl = booted.tl;
  const result = tl.render(WorkingTreePane);
  await settle();
  return { ...booted, ...result, WorkingTreePane };
}

/** 一覧（listbox）。label は状態のグループ名。 */
function list(group: 'staged' | 'changes'): HTMLElement {
  return tl.screen.getByRole('listbox', { name: group });
}

function row(group: 'staged' | 'changes', text: string): HTMLElement {
  const found = tl.within(list(group))
    .getAllByRole('option')
    .find((el) => el.textContent?.includes(text) === true);
  if (found === undefined) throw new Error(`行が無い: ${text}`);
  return found;
}

describe('WorkingTreePane', () => {
  it('ステージ済みと変更の 2 つの一覧に、それぞれの行と件数を出す', async () => {
    await show();
    await tl.waitFor(() => expect(tl.within(list('changes')).getAllByRole('option')).toHaveLength(4));
    expect(tl.within(list('staged')).getAllByRole('option')).toHaveLength(1);
    expect(row('staged', 'readme.md').textContent).toContain('docs/');
    expect(tl.screen.getByRole('heading', { name: /ステージ済み/ }).textContent).toContain('1');
    expect(tl.screen.getByRole('heading', { name: /変更/ }).textContent).toContain('4');
  });

  it('行を押すとその行が選ばれ、差分を取りに行く', async () => {
    const { shell, fake } = await show();
    await tl.waitFor(() => row('changes', 'b.ts'));
    await tl.fireEvent.click(row('changes', 'b.ts'));
    await settle();

    expect(shell.repo.tree.selected).toEqual({ path: 'src/b.ts', side: 'unstaged' });
    expect(row('changes', 'b.ts').getAttribute('aria-selected')).toBe('true');
    expect(row('changes', 'a.ts').getAttribute('aria-selected')).toBe('false');
    expect(fake.last('diff.get')).toMatchObject({ path: 'src/b.ts' });
  });

  it('「すべてステージ」「すべて戻す」は範囲指定で送り、一覧が入れ替わる', async () => {
    const { fake } = await show();
    await tl.waitFor(() => row('changes', 'a.ts'));

    await tl.fireEvent.click(tl.screen.getByRole('button', { name: 'すべてステージ' }));
    await settle();
    expect(fake.last('worktree.stage')).toEqual({ session: 's1', target: { kind: 'filtered', filter: { group: 'changes' } } });
    await tl.waitFor(() => expect(tl.within(list('staged')).getAllByRole('option')).toHaveLength(5));

    await tl.fireEvent.click(tl.screen.getByRole('button', { name: 'すべて戻す' }));
    await settle();
    expect(fake.last('worktree.unstage')).toEqual({ session: 's1', target: { kind: 'filtered', filter: { group: 'staged' } } });
    await tl.waitFor(() => expect(tl.within(list('staged')).queryAllByRole('option')).toHaveLength(0));
  });

  it('行のダブルクリックで、その 1 件をステージ／アンステージする', async () => {
    const { fake } = await show();
    await tl.waitFor(() => row('changes', 'c.ts'));

    await tl.fireEvent.dblClick(row('changes', 'c.ts'));
    await settle();
    expect(fake.last('worktree.stage')).toEqual({ session: 's1', target: { kind: 'paths', paths: ['src/c.ts'] } });
    await tl.waitFor(() => row('staged', 'c.ts'));

    await tl.fireEvent.dblClick(row('staged', 'readme.md'));
    await settle();
    expect(fake.last('worktree.unstage')).toEqual({ session: 's1', target: { kind: 'paths', paths: ['docs/readme.md'] } });
  });

  it('ペインを破棄して作り直しても、選択と複数選択が残る', async () => {
    const { shell, unmount, WorkingTreePane } = await show();
    await tl.waitFor(() => row('changes', 'a.ts'));

    await tl.fireEvent.click(row('changes', 'a.ts'));
    await tl.fireEvent.click(row('changes', 'c.ts'), { ctrlKey: true });
    await settle();
    expect(shell.repo.tree.selected).toEqual({ path: 'src/a.ts', side: 'unstaged' });
    expect([...shell.repo.tree.multiSelection('unstaged').selected].sort()).toEqual(['src/a.ts', 'src/c.ts']);

    unmount();
    expect(tl.screen.queryByRole('listbox', { name: 'changes' })).toBeNull();
    tl.render(WorkingTreePane);
    await settle();

    await tl.waitFor(() => expect(row('changes', 'a.ts').getAttribute('aria-selected')).toBe('true'));
    // 複数選択は見た目（class）で出る。選択の印（aria-selected）は単一選択の 1 件だけ
    expect(row('changes', 'a.ts').classList.contains('multi-selected')).toBe(true);
    expect(row('changes', 'c.ts').classList.contains('multi-selected')).toBe(true);
    expect(row('changes', 'b.ts').classList.contains('multi-selected')).toBe(false);
    expect(shell.repo.tree.selected).toEqual({ path: 'src/a.ts', side: 'unstaged' });
  });
});
