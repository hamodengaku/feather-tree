import { describe, expect, it } from 'vitest';
import { boot, entry, gitFailed, settle, stash, stashOid, type FakeApi } from './fakeApi.js';

/*
 * Stash 保存モードと解放モード（決定 31。state/stash.svelte.ts）。
 * 見たいのは「いつ一覧（#28 = git）を取るか／取らないか」と、「pop / drop で消えた stash を選んだままにしない」こと。
 */

describe('Stash 解放モード: 一覧の取得', () => {
  it('モードに入るまで一覧を取らない。入ると 1 回取り、行き来しても取り直さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').stashes = [stash(0)];
    });
    expect(fake.count('stash.list')).toBe(0);

    await shell.setViewMode('stash-list');
    expect(fake.count('stash.list')).toBe(1);
    expect(shell.repo.stash.stashes).toHaveLength(1);

    await shell.setViewMode('diff');
    await shell.setViewMode('stash-list');
    expect(fake.count('stash.list')).toBe(1);
  });

  it('0 件でも取得済みとして扱う', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
    });
    await shell.repo.stash.sync();
    expect(shell.repo.stash.stashes).toHaveLength(0);
    expect(shell.repo.stash.loaded).toBe(true);
    expect(fake.count('stash.list')).toBe(1);
  });

  it('解放モードで更新を押すと一覧も取り直す。差分モードでは取り直さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0)];
    });
    await shell.refresh('full');
    expect(fake.count('stash.list')).toBe(2);

    await shell.setViewMode('diff');
    await shell.refresh('full');
    expect(fake.count('stash.list')).toBe(2);
  });

  it('取得に失敗したら見せる', async () => {
    const { shell } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.fail('stash.list', gitFailed('一覧を取れません'));
    });
    expect(shell.error?.message).toBe('一覧を取れません');
    expect(shell.repo.stash.loaded).toBe(true);
    expect(shell.repo.stash.stashes).toEqual([]);
  });
});

describe('Stash 解放モード: 選択と詳細', () => {
  async function bootList() {
    return boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0), stash(1)];
      f.repo('s1').stashFiles = [{ status: 'M', path: 'a.txt', origPath: null }];
    });
  }

  it('stash を選ぶと変更ファイルを 1 回だけ取り、ファイルを選ぶと diff を取る', async () => {
    const { shell, fake } = await bootList();
    await shell.repo.stash.select(stashOid(0));
    expect(fake.last('stash.files')).toEqual({ session: 's1', stash: { index: 0, oid: stashOid(0) } });
    expect(shell.repo.stash.detail.files).toHaveLength(1);

    await shell.repo.stash.select(stashOid(0));
    expect(fake.count('stash.files')).toBe(1);

    await shell.repo.stash.detail.selectPath('a.txt');
    expect(fake.count('stash.diff')).toBe(1);
    expect(shell.repo.stash.detail.diff?.path).toBe('a.txt');
    expect(shell.repo.stash.detail.diff?.hunkStageable).toBe(false);
  });

  it('別の stash へ移ると、前の stash のファイル選択と差分を捨てる', async () => {
    const { shell } = await bootList();
    await shell.repo.stash.select(stashOid(0));
    await shell.repo.stash.detail.selectPath('a.txt');
    await shell.repo.stash.select(stashOid(1));
    expect(shell.repo.stash.detail.selectedPath).toBeNull();
    expect(shell.repo.stash.detail.diff).toBeNull();
  });

  it('一覧に無い oid は選べない（何も呼ばない）', async () => {
    const { shell, fake } = await bootList();
    await shell.repo.stash.select('ffff0000');
    expect(shell.repo.stash.selected).toBeNull();
    expect(fake.count('stash.files')).toBe(0);
  });
});

describe('Stash 保存モード: 保存', () => {
  it('変更とメッセージが揃って初めて保存できる。未ステージ・未追跡だけでもよい', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
    });
    expect(shell.repo.stash.canSave).toBe(false);
    shell.repo.stash.message = '退避のメモ';
    expect(shell.repo.stash.canSave).toBe(true);
    shell.repo.stash.message = '   ';
    expect(shell.repo.stash.canSave).toBe(false);

    const { shell: unstaged } = await boot((f) => {
      f.repo('s1').changes = [entry('b.txt'), entry('new.txt', { kind: 'untracked', worktree: '?' })];
    });
    unstaged.repo.stash.message = '退避のメモ';
    expect(unstaged.repo.stash.canSave).toBe(true);
  });

  it('変更が 1 件も無ければ保存できない', async () => {
    const { shell } = await boot();
    shell.repo.stash.message = '退避のメモ';
    expect(shell.repo.stash.canSave).toBe(false);
  });

  it('保存すると結果の一覧を取り込み（一覧は取りに行かない）、欄を空にし、一覧（status）を読み直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash' };
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.repo('s1').changes = [entry('new.txt', { kind: 'untracked', worktree: '?' })];
    });
    shell.repo.stash.message = '退避のメモ';
    const summaries = fake.count('status.getSummary');

    await shell.repo.stash.save();

    expect(fake.last('stash.save')).toEqual({ session: 's1', message: '退避のメモ' });
    expect(shell.repo.tree.summary?.counts.total).toBe(0);
    expect(shell.repo.stash.stashes).toHaveLength(1);
    expect(shell.repo.stash.stashes[0]?.message).toContain('退避のメモ');
    expect(shell.repo.stash.message).toBe('');
    expect(fake.count('stash.list')).toBe(0);
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
  });

  /*
   * 意図した変更: 失敗しても世代は進むが、Stash 解放モードでなければ一覧（#28）を取りに行かない。
   * 旧い実装は失敗のたびに一覧を取り直していた。
   */
  it('失敗したら一覧（status）は読み直すが、解放モードでなければ stash の一覧は取らない', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash' };
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.fail('stash.save', gitFailed('まだコミットが 1 つもないため実行できません。先にコミットしてください。'));
    });
    shell.repo.stash.message = '初回コミット前';
    const summaries = fake.count('status.getSummary');
    const stashesRev = shell.repo.revs.stashes;

    await shell.repo.stash.save();
    await settle();

    expect(shell.error?.message).toContain('コミットが 1 つもない');
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
    expect(fake.count('stash.list')).toBe(0);
    expect(shell.repo.revs.stashes).toBeGreaterThan(stashesRev);
    // メッセージは消さない（やり直せるように）
    expect(shell.repo.stash.message).toBe('初回コミット前');

    // 解放モードに入ったときに、進んだ世代に合わせて取る
    await shell.setViewMode('stash-list');
    expect(fake.count('stash.list')).toBe(1);
  });
});

describe('stash の展開と破棄', () => {
  it('pop すると一覧から消え、選択も畳む', async () => {
    const { shell } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0), stash(1)];
      f.repo('s1').stashFiles = [{ status: 'M', path: 'a.txt', origPath: null }];
    });
    await shell.repo.stash.select(stashOid(0));
    await shell.repo.stash.detail.selectPath('a.txt');

    await shell.repo.stash.apply({ index: 0, oid: stashOid(0) }, true);

    expect(shell.repo.stash.stashes).toHaveLength(1);
    expect(shell.repo.stash.selected).toBeNull();
    expect(shell.repo.stash.detail.files).toHaveLength(0);
    expect(shell.repo.stash.detail.diff).toBeNull();
  });

  it('apply では一覧も選択もそのまま', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0)];
    });
    await shell.repo.stash.select(stashOid(0));
    await shell.repo.stash.apply({ index: 0, oid: stashOid(0) }, false);
    expect(fake.last('stash.apply')).toEqual({ session: 's1', stash: { index: 0, oid: stashOid(0) }, drop: false });
    expect(shell.repo.stash.stashes).toHaveLength(1);
    expect(shell.repo.stash.selected).toBe(stashOid(0));
  });

  it('破棄は main が確認を強制し、承認すると消える', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0)];
      f.requireConfirmation('stash.drop', 'stash-drop');
    });

    await shell.repo.stash.drop({ index: 0, oid: stashOid(0) });
    expect(shell.pendingConfirmation?.confirmation.action).toBe('stash-drop');
    expect(shell.repo.stash.stashes).toHaveLength(1);

    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['stash.drop']);
    expect(shell.repo.stash.stashes).toHaveLength(0);
  });

  it('pop が競合で失敗しても、作業ツリーと一覧を 1 回ずつ取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0)];
      f.fail('stash.apply', gitFailed('コンフリクトが発生しました。'));
    });
    const lists = fake.count('stash.list');
    const summaries = fake.count('status.getSummary');

    await shell.repo.stash.apply({ index: 0, oid: stashOid(0) }, true);
    await settle();

    expect(shell.error?.message).toContain('コンフリクト');
    expect(fake.count('stash.list')).toBe(lists + 1);
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
  });
});

describe('タブとの関係', () => {
  it('タブごとに一覧を持ち、戻ってきても取り直さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash-list' };
      f.repo('s1').stashes = [stash(0)];
    });
    expect(fake.count('stash.list')).toBe(1);

    // 別のタブは別のリポジトリ。見せた時点で、そのタブの一覧を取る
    await shell.activate('s2');
    expect(fake.last('stash.list')).toEqual({ session: 's2' });
    expect(shell.repo.stash.stashes).toHaveLength(0);

    await shell.activate('s1');
    expect(shell.repo.stash.loaded).toBe(true);
    expect(shell.repo.stash.stashes).toHaveLength(1);
    expect(fake.count('stash.list')).toBe(2);
  });
});

/*
 * Stash 保存モードの一覧（決定 31 の 2026-11-01 追記）。1 つのファイルを上下 2 つの一覧に跨がらせないため、
 * 1 パス 1 行の一覧から選び、差分は HEAD → 作業ツリーの 1 本（combined）。
 */
describe('Stash 保存モード: 1 パス 1 行の一覧', () => {
  function mixed(f: FakeApi): void {
    f.layout = { ...f.layout, viewMode: 'stash' };
    f.repo('s1').staged = [entry('a.txt', { staged: 'M', worktree: '.' })];
    f.repo('s1').changes = [entry('a.txt', { worktree: 'M' }), entry('new.txt', { kind: 'untracked', worktree: '?' })];
  }

  it('ステージ済みかつ未ステージの変更もあるファイルは 1 行だけになる', async () => {
    const { shell } = await boot(mixed);
    expect(shell.repo.tree.all.entries.map((e) => e?.path)).toEqual(['a.txt', 'new.txt']);
  });

  it('一覧から選ぶと HEAD → 作業ツリーの diff を取る', async () => {
    const { shell, fake } = await boot(mixed);
    await shell.repo.tree.select({ path: 'a.txt', side: 'combined' });
    expect(fake.last('diff.get')).toEqual({ session: 's1', path: 'a.txt', side: 'combined' });
  });

  it('一覧の行はダブルクリックしてもステージ操作を呼ばない', async () => {
    const { shell, fake } = await boot(mixed);
    await shell.repo.tree.toggleStage({ path: 'a.txt', side: 'combined' });
    expect(fake.count('worktree.stage')).toBe(0);
    expect(fake.count('worktree.unstage')).toBe(0);
  });

  /*
   * 意図した変更: 2 つの一覧で選んだ側を覚えている。Stash 保存モードへ行って戻っても、選んだ側の行のまま
   * （旧い実装は戻るときに `all` の行の状態から決め直していて、MM のファイルは「変更」の側に移っていた）。
   */
  it('差分モードとの行き来で同じファイルの選択を保ち、戻ると選んだ側の行のまま', async () => {
    const { shell, fake } = await boot((f) => {
      mixed(f);
      f.layout = { ...f.layout, viewMode: 'diff' };
    });
    await shell.repo.tree.select({ path: 'a.txt', side: 'staged' });

    await shell.setViewMode('stash');
    expect(shell.repo.tree.selected).toEqual({ path: 'a.txt', side: 'combined' });
    expect(fake.last('diff.get')).toEqual({ session: 's1', path: 'a.txt', side: 'combined' });

    await shell.setViewMode('diff');
    expect(shell.repo.tree.selected).toEqual({ path: 'a.txt', side: 'staged' });
    expect(fake.last('diff.get')).toEqual({ session: 's1', path: 'a.txt', side: 'staged' });
  });

  it('1 パス 1 行の一覧で選んだファイルは、差分モードではエントリの状態で側を決める', async () => {
    const { shell } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'stash' };
      f.repo('s1').staged = [entry('only-staged.txt', { staged: 'M', worktree: '.' })];
      f.repo('s1').changes = [entry('mixed.txt', { worktree: 'M' })];
    });
    await shell.repo.tree.select({ path: 'only-staged.txt', side: 'combined' });
    await shell.setViewMode('diff');
    expect(shell.repo.tree.selected).toEqual({ path: 'only-staged.txt', side: 'staged' });

    await shell.setViewMode('stash');
    await shell.repo.tree.select({ path: 'mixed.txt', side: 'combined' });
    await shell.setViewMode('diff');
    expect(shell.repo.tree.selected).toEqual({ path: 'mixed.txt', side: 'unstaged' });
  });
});
