import { describe, expect, it } from 'vitest';
import { deferred } from '@feathertree/testkit/async';
import { boot, commit, entry, settle, stash, stashOid } from './fakeApi.js';

/*
 * 読み直しの規則（docs/08-refactor-plan.md 4.5・R6 の完了条件）。
 *
 * 規則は 1 つ: main が断面ごとの世代を知らせてくる（呼び出しの結果と `sessionChanged`）。タブの状態はそれを取り込み、
 * **見えているタブの、いまのモードが出しているもののうち、世代が古いものだけ**を取り直す。
 * 旧い状態層の「操作の後に X を読み直す／読み直さない」「タブを切り替えたらキャッシュから復元する」は、
 * ここでは世代の言葉で確かめる。
 */

describe('タブ切替に退避と復元が無い', () => {
  it('2 つのタブの状態は独立していて、切り替えても選択・コミットメッセージが残る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.repo('s2').changes = [entry('b.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    shell.repo.tree.commitMessage = 's1 のメッセージ';

    await shell.activate('s2');
    expect(shell.repo.tree.selected).toBeNull();
    await shell.repo.tree.select({ path: 'b.txt', side: 'unstaged' });
    shell.repo.tree.commitMessage = 's2 のメッセージ';

    const mark = fake.mark();
    await shell.activate('s1');

    expect(shell.repo.tree.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.commitMessage).toBe('s1 のメッセージ');
    expect(shell.repo.tree.diff?.path).toBe('a.txt');
    // 見えていない s2 の状態もそのまま残っている
    expect(shell.repoOf('s2')?.tree.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
    expect(shell.repoOf('s2')?.tree.commitMessage).toBe('s2 のメッセージ');
    // 戻るときは main へアクティブの通知を 1 回送るだけ。git を起動する呼び出し（更新）も、一覧・差分の取り直しも無い
    expect(fake.since(mark)).toEqual(['session.activate']);
    expect(fake.count('session.refresh')).toBe(0);
  });

  it('コミットログモードの履歴と選んだコミットも、タブごとに残る', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'log' };
      f.repo('s1').commits = [commit('aaa1111')];
      f.repo('s2').commits = [commit('bbb2222'), commit('ccc3333')];
    });
    await shell.repo.log.select('aaa1111');

    await shell.activate('s2');
    expect(shell.repo.log.commits.map((c) => c.oid)).toEqual(['bbb2222', 'ccc3333']);
    expect(shell.repo.log.selectedCommit).toBeNull();

    const mark = fake.mark();
    await shell.activate('s1');
    expect(shell.repo.log.commits.map((c) => c.oid)).toEqual(['aaa1111']);
    expect(shell.repo.log.selectedCommit).toBe('aaa1111');
    expect(fake.since(mark)).toEqual(['session.activate']);
    // s1 の履歴は最初の 1 回だけ
    expect(fake.inputs('log.getPage').filter((i) => i.session === 's1')).toHaveLength(1);
  });

  it('同じタブを選び直しても何も呼ばない', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    await shell.activate('s1');
    expect(fake.since(mark)).toEqual([]);
  });
});

describe('見えていないもののために取りに行かない', () => {
  it('差分モードでは、操作をしても通知が来ても、履歴・stash 一覧・Unity を取りに行かない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('Assets/P.prefab')];
      f.repo('s1').staged = [entry('c.txt', { staged: 'M' })];
      f.repo('s1').commits = [commit('aaa1111')];
      f.repo('s1').stashes = [stash(0)];
    });
    await shell.repo.tree.select({ path: 'Assets/P.prefab', side: 'unstaged' });
    shell.repo.tree.commitMessage = 'コミット';
    await shell.repo.tree.commit();
    await shell.repo.refs.pull();
    fake.advance('s1', ['log', 'stashes', 'branches']);
    await settle();
    await shell.refresh('full');

    expect(fake.count('log.getPage')).toBe(0);
    expect(fake.count('stash.list')).toBe(0);
    expect(fake.count('unity.getView')).toBe(0);
    expect(fake.count('diff.get')).toBeGreaterThan(0);
  });

  it('Unity モードでは、選んでもステージしても更新しても diff.get を呼ばない', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'unity' };
      f.repo('s1').changes = [entry('Assets/P.prefab')];
    });
    await shell.repo.tree.select({ path: 'Assets/P.prefab', side: 'unstaged' });
    await shell.repo.tree.stageHunks([{ index: 0, header: '@@ -1 +1 @@', lineCount: 2, lines: null }]);
    await shell.refresh('full');

    expect(fake.count('unity.getView')).toBeGreaterThan(0);
    expect(fake.count('diff.get')).toBe(0);
  });

  it('コミットログモード・Stash 解放モードでファイルを選んでも、差分は取らない', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'log' };
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.setViewMode('stash-list');
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });

    expect(fake.count('diff.get')).toBe(0);
    // 差分モードに戻れば、その場で取る
    await shell.setViewMode('diff');
    expect(fake.count('diff.get')).toBe(1);
  });
});

describe('世代が進んだら、見えているものだけが取り直される', () => {
  it('status が進むと一覧と、出している差分を取り直す。同じ世代を 2 度届けても 2 度目は何も起きない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    const repo = fake.repo('s1');
    repo.changes = [entry('a.txt'), entry('b.txt')];
    repo.revs.status += 1;
    repo.revs.worktree += 1;
    const event = { sessionId: 's1', revs: { ...repo.revs }, changed: ['status', 'worktree'] as const };

    const mark = fake.mark();
    fake.emit('sessionChanged', { ...event, changed: [...event.changed] });
    await settle();
    const first = fake.since(mark);
    expect(first.filter((n) => n === 'status.getSummary')).toHaveLength(1);
    expect(first.filter((n) => n === 'diff.get')).toHaveLength(1);
    expect(first).not.toContain('branch.list');
    expect(shell.repo.tree.changes.total).toBe(2);

    const again = fake.mark();
    fake.emit('sessionChanged', { ...event, changed: [...event.changed] });
    await settle();
    expect(fake.since(again)).toEqual([]);
  });

  it('branches が進むとブランチ一覧だけを取り直す', async () => {
    const { fake } = await boot();
    const mark = fake.mark();
    fake.advance('s1', ['branches']);
    await settle();
    expect(fake.since(mark)).toEqual(['branch.list']);
  });

  it('log が進んでも、差分モードでは何も取らない。コミットログモードなら履歴を取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    let mark = fake.mark();
    fake.advance('s1', ['log']);
    await settle();
    expect(fake.since(mark)).toEqual([]);

    await shell.setViewMode('log');
    expect(fake.count('log.getPage')).toBe(1);
    mark = fake.mark();
    fake.advance('s1', ['log']);
    await settle();
    expect(fake.since(mark)).toEqual(['log.getPage']);
  });

  it('stashes が進むと、Stash 解放モードでだけ一覧を取り直す', async () => {
    const { shell, fake } = await boot();
    fake.advance('s1', ['stashes']);
    await settle();
    expect(fake.count('stash.list')).toBe(0);

    await shell.setViewMode('stash-list');
    expect(fake.count('stash.list')).toBe(1);
    fake.advance('s1', ['stashes']);
    await settle();
    expect(fake.count('stash.list')).toBe(2);
  });

  it('見えていないタブの世代が進んでも取りに行かない。戻ったときに読み直す（意図した変更）', async () => {
    const { shell, fake } = await boot();
    await shell.activate('s2');
    await shell.activate('s1');

    const mark = fake.mark();
    fake.repo('s2').changes = [entry('external.txt')];
    fake.advance('s2', ['status']);
    await settle();
    expect(fake.since(mark)).toEqual([]);
    // 世代だけは覚えている
    expect(shell.repoOf('s2')?.revs.status).toBe(fake.repo('s2').revs.status);

    await shell.activate('s2');
    expect(fake.inputs('status.getSummary').slice(-1)).toEqual([{ session: 's2' }]);
    expect(shell.repo.tree.changes.entries.map((e) => e?.path)).toEqual(['external.txt']);
  });

  /*
   * main は列の仕事の終わりに通知を送ってから応答を返すので、同じ世代が「通知 → 結果」の順に 2 度届く。
   * どちらで取り込んでも、取り直しは 1 回でなければならない（旧い実装は結果を受けて 1 回だけ読んでいた）。
   */
  it('操作の結果と通知の両方で同じ世代が届いても、取り直しは 1 回', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });

    const mark = fake.mark();
    await shell.repo.tree.stage({ kind: 'paths', paths: ['a.txt'] });
    await settle();
    const after = fake.since(mark);
    expect(after.filter((n) => n === 'status.getSummary')).toHaveLength(1);
    expect(after.filter((n) => n === 'status.getPage')).toHaveLength(3);
    // 選択は b.txt に移り、その差分を 1 回だけ取る
    expect(shell.repo.tree.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
    expect(fake.inputs('diff.get').slice(-1)).toEqual([{ session: 's1', path: 'b.txt', side: 'unstaged' }]);
    expect(after.filter((n) => n === 'diff.get')).toHaveLength(1);
  });

  it('コミットログモードでコミットしても、履歴の取得は 1 回', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'log' };
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.repo('s1').commits = [commit('aaa1111')];
    });
    shell.repo.tree.commitMessage = 'コミット';
    const before = fake.count('log.getPage');

    await shell.repo.tree.commit();
    await settle();

    expect(fake.count('log.getPage')).toBe(before + 1);
  });

  it('Stash 解放モードで pop しても、結果に載った一覧を使い、一覧を取りに行かない', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0), stash(1)];
    });
    expect(fake.count('stash.list')).toBe(1);

    await shell.repo.stash.apply({ index: 0, oid: stashOid(0) }, true);
    await settle();

    expect(fake.count('stash.list')).toBe(1);
    expect(shell.repo.stash.stashes).toHaveLength(1);
  });
});

describe('操作の結果の世代は、操作を始めたタブに付く', () => {
  it('操作中に別のタブへ移っても、移った先を読み直さず、戻ったときに読み直す', async () => {
    const { shell, fake } = await boot();
    await shell.activate('s2');
    await shell.activate('s1');
    fake.hold('remote.fetch');

    const fetching = shell.repo.refs.fetch('origin');
    await settle();
    expect(shell.isUpdating('s1')).toBe(true);

    await shell.activate('s2');
    expect(shell.isUpdating('s1')).toBe(true);
    expect(shell.isUpdating('s2')).toBe(false);

    const mark = fake.mark();
    fake.release('remote.fetch');
    await fetching;
    await settle();

    expect(shell.isUpdating('s1')).toBe(false);
    // 終わったときに見えている s2 も、見えていない s1 も読み直さない
    expect(fake.since(mark)).toEqual([]);

    await shell.activate('s1');
    const back = fake.calls.slice(mark + 1);
    expect(back.filter((c) => c.name === 'status.getSummary').map((c) => c.input)).toEqual([{ session: 's1' }]);
    expect(back.filter((c) => c.name === 'branch.list').map((c) => c.input)).toEqual([{ session: 's1' }]);
  });

  it('操作中に離れなかったタブは、その場で反映する', async () => {
    const { shell, fake } = await boot();
    const before = fake.count('branch.list');

    await shell.repo.refs.fetch('origin');

    expect(fake.count('branch.list')).toBe(before + 1);
    expect(shell.isUpdating('s1')).toBe(false);
  });
});

describe('追い越された応答を捨てる', () => {
  it('一覧の取り直しが重なったら、後から始めたものだけを採る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    const repo = fake.repo('s1');
    const slow = fake.gate('status.getSummary');
    repo.changes = [entry('old.txt')];
    fake.advance('s1', ['status']);
    await settle();

    repo.changes = [entry('new.txt')];
    fake.advance('s1', ['status']);
    await settle();
    expect(shell.repo.tree.changes.entries.map((e) => e?.path)).toEqual(['new.txt']);

    slow.resolve();
    await settle();
    expect(shell.repo.tree.changes.entries.map((e) => e?.path)).toEqual(['new.txt']);
    expect(shell.repo.tree.summary?.revs.status).toBe(repo.revs.status);
  });

  it('遅れて届いた前のファイルの差分は、新しい選択の差分を上書きしない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
    });
    const slow = fake.gate('diff.get');
    const first = shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'b.txt', side: 'unstaged' });
    slow.resolve();
    await first;

    expect(shell.repo.tree.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
    expect(shell.repo.tree.diff?.path).toBe('b.txt');
    expect(shell.repo.tree.diffLoading).toBe(false);
  });

  it('選択が外れたあとに届いた差分も取り込まない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    const slow = fake.gate('diff.get');
    const pending = shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.stage({ kind: 'filtered', filter: { group: 'changes' } });
    slow.resolve();
    await pending;

    expect(shell.repo.tree.selected).toBeNull();
    expect(shell.repo.tree.diff).toBeNull();
  });
});

describe('同じファイルの読み直しで「読み込み中」に差し替えない', () => {
  it('ステージ後の読み直しの最中も、前の差分を出したまま', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    const seen: { loading: boolean; shown: string | null }[] = [];
    fake.respond('diff.get', (ctx) => {
      seen.push({ loading: shell.repo.tree.diffLoading, shown: shell.repo.tree.diff?.path ?? null });
      return ctx.next();
    });

    await shell.repo.tree.stageHunks([{ index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 4, lines: null }]);
    await settle();

    expect(seen).toEqual([{ loading: false, shown: 'a.txt' }]);
    expect(shell.repo.tree.diffLoading).toBe(false);
    expect(shell.repo.tree.diff?.path).toBe('a.txt');
  });

  it('別のファイルを選んだときは読み込み中を出す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    const slow = deferred<void>();
    fake.respond('diff.get', async (ctx) => {
      await slow.promise;
      return ctx.next();
    });

    const pending = shell.repo.tree.select({ path: 'b.txt', side: 'unstaged' });
    expect(shell.repo.tree.diffLoading).toBe(true);
    // 前のファイルの中身は、見出しと食い違うので出さない
    expect(shell.repo.tree.diff).toBeNull();
    slow.resolve();
    await pending;
    expect(shell.repo.tree.diffLoading).toBe(false);
  });
});
