import { describe, expect, it } from 'vitest';
import { boot, commit, gitFailed, settle } from './fakeApi.js';

/*
 * コミットログモード（決定 27。state/log.svelte.ts）。
 * 履歴はコミットログモードが見えているときだけ取る。旧い ensureLog は無くなり、モードに入る・世代が進むで取り直す。
 */

describe('履歴の取得', () => {
  it('モードを切り替えるとレイアウトに保存される', async () => {
    const { shell, fake } = await boot();
    expect(shell.viewMode).toBe('diff');
    await shell.setViewMode('log');
    expect(shell.viewMode).toBe('log');
    expect(fake.last('layout.update')).toEqual({ patch: { viewMode: 'log' } });
  });

  it('モードに入るまで履歴は取らない。入ると 1 ページ目を取り、ページ未満なら打ち止め', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111'), commit('bbb2222')];
    });
    expect(fake.count('log.getPage')).toBe(0);

    await shell.setViewMode('log');

    expect(fake.inputs('log.getPage')).toEqual([{ session: 's1', skip: 0 }]);
    expect(shell.repo.log.commits.map((c) => c.oid)).toEqual(['aaa1111', 'bbb2222']);
    expect(shell.repo.log.complete).toBe(true);
    expect(shell.repo.log.loading).toBe(false);
  });

  it('取得済みで世代が同じなら、モードを行き来しても取り直さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    await shell.setViewMode('log');
    await shell.setViewMode('diff');
    await shell.setViewMode('log');
    expect(fake.count('log.getPage')).toBe(1);
  });

  it('末尾まで読むと skip 付きで次のページを取り、最後まで来たら止まる', async () => {
    const { shell, fake } = await boot((f) => {
      f.preferences = { ...f.preferences, logPageSize: 2 };
      f.repo('s1').commits = [commit('c1'), commit('c2'), commit('c3')];
    });
    await shell.setViewMode('log');
    expect(shell.repo.log.commits).toHaveLength(2);
    expect(shell.repo.log.complete).toBe(false);

    await shell.repo.log.loadMore();
    expect(fake.last('log.getPage')).toEqual({ session: 's1', skip: 2 });
    expect(shell.repo.log.commits.map((c) => c.oid)).toEqual(['c1', 'c2', 'c3']);
    expect(shell.repo.log.complete).toBe(true);

    await shell.repo.log.loadMore();
    expect(fake.count('log.getPage')).toBe(2);
  });

  it('取得に失敗したら見せる', async () => {
    const { shell, fake } = await boot((f) => {
      f.fail('log.getPage', gitFailed('履歴を取れません'));
    });
    await shell.setViewMode('log');
    expect(shell.error?.message).toBe('履歴を取れません');
    expect(shell.repo.log.loading).toBe(false);
    // 取れていないので、次に見せるときにもう一度取りに行く
    fake.reset('log.getPage');
    await shell.repo.log.sync();
    expect(fake.count('log.getPage')).toBe(2);
  });
});

describe('コミットの詳細', () => {
  async function bootWithCommits() {
    return boot((f) => {
      f.layout = { ...f.layout, viewMode: 'log' };
      f.repo('s1').commits = [commit('aaa1111'), commit('bbb2222')];
      f.repo('s1').commitFiles = [{ status: 'M', path: 'src/a.ts', origPath: null }];
    });
  }

  it('コミットを選ぶと変更ファイル一覧を 1 回だけ取る（ファイルを選ぶまで diff は取らない）', async () => {
    const { shell, fake } = await bootWithCommits();
    await shell.repo.log.select('aaa1111');
    expect(fake.last('log.commitFiles')).toEqual({ session: 's1', oid: 'aaa1111' });
    expect(shell.repo.log.detail.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(fake.count('log.commitDiff')).toBe(0);

    await shell.repo.log.select('aaa1111');
    expect(fake.count('log.commitFiles')).toBe(1);
  });

  it('ファイルを選ぶとそのコミットの diff を取り、選び直しても取り直さない', async () => {
    const { shell, fake } = await bootWithCommits();
    await shell.repo.log.select('aaa1111');
    await shell.repo.log.detail.selectPath('src/a.ts');
    expect(fake.last('log.commitDiff')).toEqual({ session: 's1', oid: 'aaa1111', path: 'src/a.ts' });
    expect(shell.repo.log.detail.diff?.path).toBe('src/a.ts');
    expect(shell.repo.log.detail.diff?.hunkStageable).toBe(false);

    await shell.repo.log.detail.selectPath('src/a.ts');
    expect(fake.count('log.commitDiff')).toBe(1);
  });

  it('別のコミットを選ぶと、前のコミットのファイル選択と差分は消える', async () => {
    const { shell } = await bootWithCommits();
    await shell.repo.log.select('aaa1111');
    await shell.repo.log.detail.selectPath('src/a.ts');
    expect(shell.repo.log.detail.diff).not.toBeNull();

    await shell.repo.log.select('bbb2222');
    expect(shell.repo.log.detail.selectedPath).toBeNull();
    expect(shell.repo.log.detail.diff).toBeNull();
  });

  it('履歴を取り直したら、選んでいたコミットは外れる', async () => {
    const { shell, fake } = await bootWithCommits();
    await shell.repo.log.select('aaa1111');
    fake.advance('s1', ['log']);
    await settle();
    expect(shell.repo.log.selectedCommit).toBeNull();
    expect(shell.repo.log.detail.files).toEqual([]);
  });
});

describe('書き込み操作・更新の後の履歴', () => {
  it('差分モードでは pull のあとも履歴を取らない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    await shell.repo.refs.pull();
    expect(fake.count('log.getPage')).toBe(0);
  });

  it('コミットログモードでは pull のあとに履歴を取り直す（競合で失敗しても）', async () => {
    const { shell, fake } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'log' };
      f.repo('s1').commits = [commit('aaa1111')];
    });
    expect(fake.count('log.getPage')).toBe(1);
    await shell.repo.refs.pull();
    expect(fake.count('log.getPage')).toBe(2);

    fake.fail('remote.pull', gitFailed('コンフリクトが発生しました。'));
    await shell.repo.refs.pull();
    await settle();
    expect(fake.count('log.getPage')).toBe(3);
  });

  it('差分モードでコミットしても履歴は取らず、モードに入ったときに取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    await shell.setViewMode('log');
    await shell.setViewMode('diff');
    shell.repo.tree.commitMessage = 'コミットする';
    shell.repo.tree.amend = true;

    await shell.repo.tree.commit();
    expect(fake.count('log.getPage')).toBe(1);

    await shell.setViewMode('log');
    expect(fake.count('log.getPage')).toBe(2);
  });

  it('更新ボタンは、コミットログモードのときだけ履歴も取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    await shell.refresh('full');
    expect(fake.count('log.getPage')).toBe(0);

    await shell.setViewMode('log');
    await shell.refresh('full');
    expect(fake.count('log.getPage')).toBe(2);
  });

  it('「現在のブランチ履歴のみ」を切り替えると保存し、コミットログモードなら取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    await shell.setViewMode('log');
    const before = fake.count('log.getPage');

    await shell.setLogCurrentBranchOnly(true);

    expect(fake.last('settings.update')).toEqual({ patch: { logCurrentBranchOnly: true } });
    expect(shell.preferences?.logCurrentBranchOnly).toBe(true);
    expect(fake.count('log.getPage')).toBe(before + 1);
  });

  it('差分モードで範囲を変えたら、入ったときに取り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').commits = [commit('aaa1111')];
    });
    await shell.setViewMode('log');
    await shell.setViewMode('diff');
    await shell.setLogCurrentBranchOnly(true);
    expect(fake.count('log.getPage')).toBe(1);
    await shell.setViewMode('log');
    expect(fake.count('log.getPage')).toBe(2);
  });
});
