import { describe, expect, it } from 'vitest';
import { boot, branch, entry, gitFailed, settle } from './fakeApi.js';

/*
 * 作業ツリー（変更一覧・選択・差分ペインの中身・コミット欄）。state/tree.svelte.ts。
 */

const hunk = { index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 4, lines: null };

describe('ステージとコミット', () => {
  it('すべてステージは範囲指定 1 回で送る（パス配列を送らない）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = Array.from({ length: 500 }, (_, i) => entry(`f${String(i)}.txt`));
    });

    await shell.repo.tree.stage({ kind: 'filtered', filter: { group: 'changes' } });

    expect(fake.count('worktree.stage')).toBe(1);
    expect(fake.last('worktree.stage')).toEqual({ session: 's1', target: { kind: 'filtered', filter: { group: 'changes' } } });
    expect(JSON.stringify(fake.last('worktree.stage'))).not.toContain('f499.txt');
  });

  it('コミットできる条件（メッセージとステージ済み。amend はステージ済みが無くてもよい）', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    const tree = shell.repo.tree;
    expect(tree.canCommit).toBe(false);
    tree.commitMessage = '   ';
    expect(tree.canCommit).toBe(false);
    tree.commitMessage = 'メッセージ';
    expect(tree.canCommit).toBe(true);

    const { shell: empty } = await boot();
    empty.repo.tree.commitMessage = 'メッセージ';
    expect(empty.repo.tree.canCommit).toBe(false);
    empty.repo.tree.amend = true;
    expect(empty.repo.tree.canCommit).toBe(true);
  });

  it('コミットに成功すると欄が空になり、一覧と（件名の出所の）ブランチ一覧を取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    shell.repo.tree.commitMessage = 'コミットする';
    const pages = fake.count('status.getPage');
    const branches = fake.count('branch.list');

    expect(await shell.repo.tree.commit()).toBe(true);

    expect(fake.last('worktree.commit')).toEqual({ session: 's1', message: 'コミットする', amend: false });
    expect(shell.repo.tree.commitMessage).toBe('');
    expect(shell.repo.tree.amend).toBe(false);
    expect(fake.count('status.getPage')).toBe(pages + 3);
    expect(fake.count('branch.list')).toBe(branches + 1);
    expect(shell.repo.tree.summary?.counts.staged).toBe(0);
  });

  it('amend を入れると空の欄に HEAD のメッセージを流し込み、手を付けずに外すと空に戻る（#50）', async () => {
    const { shell, fake } = await boot();
    await shell.repo.tree.setAmend(true);
    expect(fake.count('log.headMessage')).toBe(1);
    expect(shell.repo.tree.commitMessage).toBe(fake.repo('s1').headMessage);
    await shell.repo.tree.setAmend(false);
    expect(shell.repo.tree.commitMessage).toBe('');
  });

  it('amend は書きかけを上書きせず、編集後に外しても消さない', async () => {
    const { shell, fake } = await boot();
    const tree = shell.repo.tree;
    tree.commitMessage = '書きかけ';
    await tree.setAmend(true);
    expect(fake.count('log.headMessage')).toBe(0);
    expect(tree.commitMessage).toBe('書きかけ');

    tree.commitMessage = '';
    await tree.setAmend(false);
    await tree.setAmend(true);
    tree.commitMessage += ' 追記';
    await tree.setAmend(false);
    expect(tree.commitMessage).toBe(`${fake.repo('s1').headMessage ?? ''} 追記`);
  });

  it('コミットが無いリポジトリでは amend できない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').head = { oid: null, branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };
    });
    expect(shell.repo.tree.canAmend).toBe(false);
  });

  it('確認待ちで止まったコミットでは何も読み直さず、承認して実行されたら読み直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.requireConfirmation('worktree.commit', 'amend-pushed-commit');
    });
    shell.repo.tree.commitMessage = 'やり直す';
    shell.repo.tree.amend = true;
    const before = fake.count('branch.list');

    expect(await shell.repo.tree.commit()).toBe(false);
    expect(shell.pendingConfirmation?.confirmation.action).toBe('amend-pushed-commit');
    expect(fake.count('branch.list')).toBe(before);
    expect(shell.repo.tree.commitMessage).toBe('やり直す');

    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['worktree.commit']);
    expect(fake.count('branch.list')).toBe(before + 1);
    expect(shell.repo.tree.commitMessage).toBe('');
  });
});

describe('コミット&プッシュ', () => {
  it('確認を挟み、承認でコミット → 上流へプッシュ', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.repo('s1').branches = [branch('main', { isHead: true, upstream: 'origin/main' })];
    });
    shell.repo.tree.commitMessage = 'まとめて';
    shell.pushWithCommit = true;
    expect(shell.repo.tree.commitPushes).toBe(true);

    await shell.repo.tree.submitCommit();
    expect(shell.commitPushConfirmOpen).toBe(true);
    expect(fake.count('worktree.commit')).toBe(0);

    await shell.repo.tree.acceptCommitAndPush(false);
    expect(fake.count('worktree.commit')).toBe(1);
    expect(fake.last('remote.push')).toEqual({ session: 's1', remote: 'origin', branch: 'main', setUpstream: false });
    expect(shell.preferences?.confirmCommitAndPush).toBe(true);
  });

  it('「同時にプッシュ」が外れていればコミットだけ（既定はオフ）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    expect(shell.pushWithCommit).toBe(false);
    shell.repo.tree.commitMessage = 'コミットだけ';
    await shell.repo.tree.submitCommit();
    expect(fake.count('worktree.commit')).toBe(1);
    expect(fake.count('remote.push')).toBe(0);
    expect(shell.commitPushConfirmOpen).toBe(false);
  });

  it('「同時にプッシュ」は amend 中は効かない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    shell.repo.tree.commitMessage = 'やり直し';
    shell.pushWithCommit = true;
    shell.repo.tree.amend = true;
    expect(shell.repo.tree.canPushWithCommit).toBe(false);
    expect(shell.repo.tree.commitPushes).toBe(false);
    await shell.repo.tree.submitCommit();
    expect(fake.count('worktree.commit')).toBe(1);
    expect(fake.count('remote.push')).toBe(0);
  });

  it('「再表示しない」で設定を切り、以後は確認なしで実行する。上流が無ければ上流を張る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    shell.repo.tree.commitMessage = '1 回目';
    await shell.repo.tree.requestCommitAndPush();
    await shell.repo.tree.acceptCommitAndPush(true);

    expect(fake.inputs('settings.update')).toContainEqual({ patch: { confirmCommitAndPush: false } });
    expect(fake.last('remote.push')).toEqual({ session: 's1', remote: 'origin', branch: 'main', setUpstream: true });

    fake.repo('s1').staged = [entry('b.txt', { staged: 'M' })];
    fake.advance('s1', ['status']);
    await settle();
    shell.repo.tree.commitMessage = '2 回目';
    await shell.repo.tree.requestCommitAndPush();
    expect(shell.commitPushConfirmOpen).toBe(false);
    expect(fake.count('worktree.commit')).toBe(2);
  });

  it('コミットが失敗したらプッシュしない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.preferences = { ...f.preferences, confirmCommitAndPush: false };
      f.fail('worktree.commit', { kind: 'internal', message: 'hook failed' });
    });
    shell.repo.tree.commitMessage = '失敗する';
    await shell.repo.tree.requestCommitAndPush();
    expect(fake.count('remote.push')).toBe(0);
    expect(shell.error?.message).toBe('hook failed');
    expect(shell.repo.tree.commitMessage).toBe('失敗する');
  });

  it('amend 中・detached では押せない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    shell.repo.tree.commitMessage = 'x';
    expect(shell.repo.tree.canCommitAndPush).toBe(true);
    shell.repo.tree.amend = true;
    expect(shell.repo.tree.canCommitAndPush).toBe(false);

    const { shell: detached } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.repo('s1').head = { oid: 'abc', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });
    detached.repo.tree.commitMessage = 'x';
    expect(detached.repo.tree.canCommitAndPush).toBe(false);
  });
});

describe('選んだファイルの中身', () => {
  it('ファイルを選ぶと、その一覧の側の差分を取る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.selected?.path).toBe('a.txt');
    expect(fake.last('diff.get')).toEqual({ session: 's1', path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.diff?.path).toBe('a.txt');
  });

  it('未マージのファイルは diff ではなくマーカーを読む', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('c.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
    });
    await shell.repo.tree.select({ path: 'c.txt', side: 'unstaged' });
    expect(shell.repo.tree.selectedUnmerged).toBe(true);
    expect(fake.last('diff.getConflict')).toEqual({ session: 's1', path: 'c.txt' });
    expect(fake.count('diff.get')).toBe(0);
    expect(shell.repo.tree.diff).toBeNull();
    expect(shell.repo.tree.conflict?.sections).toHaveLength(1);
  });

  it('コンフリクトの採用は座標と行数を指紋として送り、書いた後はマーカーが減った表示に読み直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('c.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
    });
    await shell.repo.tree.select({ path: 'c.txt', side: 'unstaged' });
    const section = shell.repo.tree.conflict?.sections[0];
    if (section === undefined) throw new Error('衝突が取れていない');

    await shell.repo.tree.resolveConflict(section, 'ours-theirs');

    expect(fake.last('diff.resolveConflict')).toEqual({
      session: 's1',
      path: 'c.txt',
      section: { index: 0, startLine: 1, endLine: 5, ourCount: 1, theirCount: 1 },
      choice: 'ours-theirs',
    });
    expect(shell.repo.tree.conflict?.sections).toHaveLength(0);
    // 書き戻しは作業ツリーの世代だけを進める（一覧は取り直さない）
    expect(fake.count('status.getSummary')).toBe(1);
  });

  it('出しているファイルを選び直しても取り直さない（未マージも同じ）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('c.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    expect(fake.count('diff.get')).toBe(1);

    await shell.repo.tree.select({ path: 'c.txt', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'c.txt', side: 'unstaged' });
    expect(fake.count('diff.getConflict')).toBe(1);
  });

  it('同じパスでもステージの側が違えば取り直す（中身が別物）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'a.txt', side: 'staged' });
    expect(fake.count('diff.get')).toBe(2);
    expect(fake.last('diff.get')).toEqual({ session: 's1', path: 'a.txt', side: 'staged' });
  });

  it('取得に失敗したら「差分なし」と区別して持ち、履歴に残す（パネルは開かない）。選び直すと再試行する', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.fail('diff.get', gitFailed('差分を取得できませんでした'));
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });

    expect(shell.repo.tree.diff).toBeNull();
    expect(shell.repo.tree.diffError?.message).toBe('差分を取得できませんでした');
    expect(shell.errorLog.map((e) => e.message)).toContain('差分を取得できませんでした');
    expect(shell.showCommandLog).toBe(false);

    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    expect(fake.count('diff.get')).toBe(2);
  });

  it('選択が外れると、差分の失敗の表示も消える', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.fail('diff.get', gitFailed('差分を取得できませんでした'));
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.diffError).not.toBeNull();

    await shell.repo.tree.stage({ kind: 'filtered', filter: { group: 'changes' } });
    expect(shell.repo.tree.selected).toBeNull();
    expect(shell.repo.tree.diffError).toBeNull();
  });
});

describe('差分モードの Excel（行単位の比較）', () => {
  it('Excel を選ぶと diff.get ではなく excel.getRowDiff を呼ぶ', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('data/item.xlsx'), entry('src/a.ts')];
    });
    await shell.repo.tree.select({ path: 'data/item.xlsx', side: 'unstaged' });
    expect(fake.count('excel.getRowDiff')).toBe(1);
    expect(fake.count('diff.get')).toBe(0);
    expect(shell.repo.tree.excelRowDiff?.path).toBe('data/item.xlsx');
    expect(shell.repo.tree.diff).toBeNull();

    // 同じ Excel を選び直しても取り直さない
    await shell.repo.tree.select({ path: 'data/item.xlsx', side: 'unstaged' });
    expect(fake.count('excel.getRowDiff')).toBe(1);

    // Excel 以外は従来どおり diff.get で、行単位の比較は消える
    await shell.repo.tree.select({ path: 'src/a.ts', side: 'unstaged' });
    expect(fake.count('diff.get')).toBe(1);
    expect(shell.repo.tree.excelRowDiff).toBeNull();
    // 差分モードでいる限り、Excel 差分モードの読み取りは呼ばない
    expect(fake.count('excel.listFiles') + fake.count('excel.getView')).toBe(0);
  });

  it('main が止めた行単位比較（cancelled）は失敗にしない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('data/item.xlsx')];
      f.fail('excel.getRowDiff', { kind: 'cancelled', message: '操作を中断しました。' });
    });
    await shell.repo.tree.select({ path: 'data/item.xlsx', side: 'unstaged' });
    expect(shell.repo.tree.diffError).toBeNull();
    expect(shell.errorLog).toHaveLength(0);
  });
});

describe('ステージ切替と、そのあとの選択位置', () => {
  it('ダブルクリックでステージへ移し、ステージ済みから戻す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.repo('s1').staged = [entry('z.txt', { staged: 'M' })];
    });
    await shell.repo.tree.toggleStage({ path: 'a.txt', side: 'unstaged' });
    expect(fake.last('worktree.stage')).toEqual({ session: 's1', target: { kind: 'paths', paths: ['a.txt'] } });
    expect(shell.repo.tree.staged.entries.some((e) => e?.path === 'a.txt')).toBe(true);

    await shell.repo.tree.toggleStage({ path: 'z.txt', side: 'staged' });
    expect(fake.count('worktree.unstage')).toBe(1);
    expect(shell.repo.tree.changes.entries.some((e) => e?.path === 'z.txt')).toBe(true);
  });

  it('ステージすると選択が 1 行下へ、一番下なら 1 行上へ移る', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt'), entry('c.txt')];
    });
    await shell.repo.tree.select({ path: 'b.txt', side: 'unstaged' });
    await shell.repo.tree.toggleStage({ path: 'b.txt', side: 'unstaged' });
    expect(shell.repo.tree.selected).toEqual({ path: 'c.txt', side: 'unstaged' });

    await shell.repo.tree.toggleStage({ path: 'c.txt', side: 'unstaged' });
    expect(shell.repo.tree.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
  });

  it('選択が移るのはステージが済んだあと（git を投げる時点ではまだ元の行）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
    });
    let selectedWhenStaging: unknown = null;
    fake.respond('worktree.stage', (ctx) => {
      selectedWhenStaging = shell.repo.tree.selected;
      return ctx.next();
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });

    await shell.repo.tree.toggleStage({ path: 'a.txt', side: 'unstaged' });

    expect(selectedWhenStaging).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
  });

  it('最後の 1 件をステージすると選択が外れる', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.toggleStage({ path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.selected).toBeNull();
    expect(shell.repo.tree.diff).toBeNull();
  });

  it('複数ステージすると一番下の次へ。すべてステージでは選択を解除する', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt'), entry('c.txt'), entry('d.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.stage({ kind: 'paths', paths: ['a.txt', 'b.txt', 'c.txt'] });
    expect(shell.repo.tree.selected).toEqual({ path: 'd.txt', side: 'unstaged' });

    await shell.repo.tree.stage({ kind: 'filtered', filter: { group: 'changes' } });
    expect(shell.repo.tree.selected).toBeNull();
  });

  it('反対側の一覧を選んでいるときは動かさない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
      f.repo('s1').staged = [entry('z.txt', { staged: 'M' })];
    });
    await shell.repo.tree.select({ path: 'z.txt', side: 'staged' });
    await shell.repo.tree.stage({ kind: 'paths', paths: ['a.txt'] });
    expect(shell.repo.tree.selected).toEqual({ path: 'z.txt', side: 'staged' });
  });

  it('失敗したときは選択を動かさない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
      f.fail('worktree.stage', gitFailed('失敗しました'));
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.toggleStage({ path: 'a.txt', side: 'unstaged' });
    expect(shell.repo.tree.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(shell.error?.message).toBe('失敗しました');
  });

  it('ステージはブランチ一覧を取り直さない（branches の世代が進まない）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    const before = fake.count('branch.list');
    await shell.repo.tree.stage({ kind: 'paths', paths: ['a.txt'] });
    expect(fake.count('branch.list')).toBe(before);
  });
});

describe('hunk / 行単位のステージ（対応表 #33 / #34）', () => {
  it('選択中のファイルのパスを添えて送る。アンステージも同じ形', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.repo('s1').staged = [entry('b.txt', { staged: 'M' })];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.stageHunks([hunk]);
    expect(fake.last('worktree.stageHunks')).toEqual({ session: 's1', path: 'a.txt', hunks: [hunk] });

    await shell.repo.tree.select({ path: 'b.txt', side: 'staged' });
    await shell.repo.tree.unstageHunks([hunk]);
    expect(fake.last('worktree.unstageHunks')).toEqual({ session: 's1', path: 'b.txt', hunks: [hunk] });
  });

  it('選択が無いときや空のときは呼ばない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.stageHunks([hunk]);
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    await shell.repo.tree.stageHunks([]);
    expect(fake.count('worktree.stageHunks')).toBe(0);
  });

  it('成功したら一覧と差分を取り直す（選択は動かさない）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    const summaries = fake.count('status.getSummary');
    const diffs = fake.count('diff.get');

    await shell.repo.tree.stageHunks([hunk]);

    expect(shell.repo.tree.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
    expect(fake.count('diff.get')).toBe(diffs + 1);
  });
});

describe('破棄の確認（決定 16）', () => {
  it('main が断ったら確認の内容を持ち、まだ続きを実行しない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.requireConfirmation('worktree.discard', 'discard-changes');
    });
    await shell.repo.tree.discard({ kind: 'paths', paths: ['a.txt'] });
    expect(shell.pendingConfirmation?.confirmation.confirmLabel).toBe('実行');
    expect(shell.pendingConfirmation?.confirmation.action).toBe('discard-changes');
    expect(shell.error).toBeNull();
    expect(fake.confirmed()).toEqual([]);
    expect(fake.repo('s1').changes).toHaveLength(1);
  });

  it('承認すると、main が添えた合言葉で続きを実行する', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
      f.requireConfirmation('worktree.discard', 'discard-changes');
    });
    await shell.repo.tree.discard({ kind: 'paths', paths: ['a.txt'] });
    const token = shell.pendingConfirmation?.confirmation.token;

    await shell.acceptConfirmation();

    expect(token).toBeDefined();
    expect(fake.confirmed()).toEqual(['worktree.discard']);
    expect(shell.pendingConfirmation).toBeNull();
    // 同じ呼び出しを送り直さない（送ったのは合言葉だけ）
    expect(fake.calls.filter((c) => c.name === 'worktree.discard' && !c.confirmed)).toHaveLength(1);
    expect(shell.repo.tree.changes.total).toBe(0);
  });

  it('キャンセルすると続きを実行しない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt', { kind: 'untracked', worktree: '?' })];
      f.requireConfirmation('worktree.deleteUntracked', 'delete-untracked');
    });
    await shell.repo.tree.deleteUntracked({ kind: 'filtered', filter: { group: 'untracked' } });
    shell.cancelConfirmation();
    expect(shell.pendingConfirmation).toBeNull();
    expect(fake.confirmed()).toEqual([]);
    expect(fake.count('worktree.deleteUntracked')).toBe(1);
  });

  it('確認不要な操作では確認を出さない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    await shell.repo.tree.stage({ kind: 'all' });
    expect(shell.pendingConfirmation).toBeNull();
    expect(shell.error).toBeNull();
  });
});

describe('実行されうるファイルを開く確認（脆弱性診断 §5）', () => {
  it('main が断ったら確認を出し、承認で続きを実行、キャンセルなら実行しない', async () => {
    const { shell, fake } = await boot((f) => {
      f.requireConfirmation('shell.openPath', 'open-executable-file');
    });
    await shell.repo.tree.openFile('malware.exe');
    expect(shell.pendingConfirmation?.confirmation.action).toBe('open-executable-file');
    expect(shell.error).toBeNull();
    shell.cancelConfirmation();
    expect(fake.confirmed()).toEqual([]);

    await shell.repo.tree.openFile('malware.exe');
    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['shell.openPath']);
    expect(shell.pendingConfirmation).toBeNull();
  });

  it('「フォルダで表示」の代替行動を持つ（実行せずに確かめられる）', async () => {
    const { shell, fake } = await boot((f) => {
      f.requireConfirmation('shell.openPath', 'open-executable-file');
    });
    await shell.repo.tree.openFile('malware.exe');
    expect(shell.pendingConfirmation?.secondary?.label).toBe('フォルダで表示');
    shell.pendingConfirmation?.secondary?.onClick();
    await settle();
    expect(fake.last('shell.showInFolder')).toEqual({ session: 's1', path: 'malware.exe' });
  });

  it('確認不要なファイルは確認を出さずに開き、何も読み直さない', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    await shell.repo.tree.openFile('README.md');
    expect(shell.pendingConfirmation).toBeNull();
    expect(fake.since(mark)).toEqual(['shell.openPath']);
    expect(fake.last('shell.openPath')).toEqual({ session: 's1', path: 'README.md' });
  });

  it('ターミナルで開くのはセッション id だけを渡す', async () => {
    const { shell, fake } = await boot();
    await shell.repo.tree.openTerminal();
    expect(fake.last('shell.openTerminal')).toEqual({ session: 's1' });
    expect(shell.error).toBeNull();
  });
});

describe('更新（リロード）', () => {
  it('手動更新は main に取り直させ、表示物を読み直す（非アクティブ中の外部操作を拾う）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { isHead: true })];
    });
    expect(shell.repo.refs.branches.map((b) => b.shortName)).toEqual(['main']);
    fake.repo('s1').branches = [branch('main', { isHead: true }), branch('obana/topic')];
    const summaries = fake.count('status.getSummary');

    await shell.refresh('full');

    expect(fake.last('session.refresh')).toEqual({ session: 's1', scope: 'full' });
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
    expect(shell.repo.refs.branches.map((b) => b.shortName)).toEqual(['main', 'obana/topic']);
  });

  it('更新しても利用者の入力は消さない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    shell.repo.tree.commitMessage = '書きかけのメッセージ';
    shell.repo.tree.amend = true;
    shell.createBranchOpen = true;

    await shell.refresh('full');

    expect(shell.repo.tree.commitMessage).toBe('書きかけのメッセージ');
    expect(shell.repo.tree.amend).toBe(true);
    expect(shell.createBranchOpen).toBe(true);
  });

  it('更新に失敗したら見せる', async () => {
    const { shell, fake } = await boot();
    fake.fail('session.refresh', gitFailed('status を取れません'));
    await shell.refresh('full');
    expect(shell.error?.message).toBe('status を取れません');
  });
});

describe('選択の維持（ページング）', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => entry(`f${String(i).padStart(3, '0')}.txt`));

  it('2 ページ目以降を選んでいても、更新で選択が外れない', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = many(300);
    });
    await shell.repo.tree.loadMore('changes', 200);
    await shell.repo.tree.select({ path: 'f250.txt', side: 'unstaged' });

    await shell.refresh('full');

    expect(shell.repo.tree.selected).toEqual({ path: 'f250.txt', side: 'unstaged' });
  });

  it('追加ページの要求中に来た次の要求は捨てる。応答が返った後は通る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = many(700);
    });
    const before = fake.count('status.getPage');
    fake.hold('status.getPage');

    const first = shell.repo.tree.loadMore('changes', 200);
    await settle();
    await shell.repo.tree.loadMore('changes', 210);
    await shell.repo.tree.loadMore('changes', 400);
    expect(fake.count('status.getPage')).toBe(before + 1);

    fake.release('status.getPage');
    await first;
    expect(shell.repo.tree.changes.entries[200]?.path).toBe('f200.txt');

    await shell.repo.tree.loadMore('changes', 400);
    expect(fake.count('status.getPage')).toBe(before + 2);
    expect(shell.repo.tree.changes.entries[400]?.path).toBe('f400.txt');
  });

  it('追加ページの取得が失敗しても、次の要求は通る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = many(300);
    });
    fake.fail('status.getPage', { kind: 'internal', message: 'セッションが見つかりません。' }, { once: true });
    await shell.repo.tree.loadMore('changes', 200);
    expect(shell.repo.tree.changes.entries[200]).toBeUndefined();

    await shell.repo.tree.loadMore('changes', 200);
    expect(shell.repo.tree.changes.entries[200]?.path).toBe('f200.txt');
  });

  it('全件が読めているときは、消えたファイルの選択を外す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'unstaged' });
    fake.repo('s1').changes = [entry('b.txt')];

    await shell.refresh('full');

    expect(shell.repo.tree.selected).toBeNull();
    expect(shell.repo.tree.diff).toBeNull();
  });
});

describe('複数選択（部品から移した状態）', () => {
  it('ステージ済みと下段で別々に持ち、件数が変わった一覧の選択は捨てる', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt')];
      f.repo('s1').staged = [entry('z.txt', { staged: 'M' })];
    });
    const tree = shell.repo.tree;
    tree.setMultiSelection('unstaged', { selected: new Set(['a.txt', 'b.txt']), anchorIndex: 0 });
    tree.setMultiSelection('staged', { selected: new Set(['z.txt']), anchorIndex: 0 });
    expect([...tree.multiSelection('unstaged').selected]).toEqual(['a.txt', 'b.txt']);
    // 下段の選択は、どの一覧のものかを添えて持つ（1 パス 1 行の一覧のものではない）
    expect(tree.multiSelection('combined').selected.size).toBe(0);

    fake.repo('s1').changes = [entry('a.txt')];
    fake.advance('s1', ['status']);
    await settle();
    expect(tree.multiSelection('unstaged').selected.size).toBe(0);
    expect([...tree.multiSelection('staged').selected]).toEqual(['z.txt']);
  });

  it('Stash 保存モードとの行き来で下段の一覧が入れ替わったら、下段の選択を捨てる', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt')];
    });
    shell.repo.tree.setMultiSelection('unstaged', { selected: new Set(['a.txt']), anchorIndex: 0 });
    await shell.setViewMode('log');
    // 一覧を出さないモードでは残しておく
    expect(shell.repo.tree.multiSelection('unstaged').selected.size).toBe(1);
    await shell.setViewMode('stash');
    expect(shell.repo.tree.multiSelection('unstaged').selected.size).toBe(0);
  });
});
