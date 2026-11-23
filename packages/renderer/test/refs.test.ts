import { describe, expect, it } from 'vitest';
import { boot, branch, entry, gitFailed, settle } from './fakeApi.js';

/*
 * ブランチ・リモート・リポジトリ別の設定（state/refs.svelte.ts）。
 * 旧い「操作の後にブランチ一覧を読み直す／読み直さない」は、効果表で branches の世代が進むかどうかで決まる。
 */

describe('ブランチの操作', () => {
  it('ローカル同士の切替は確認なしで即実行し、一覧（status）だけ読み直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { isHead: true }), branch('feature')];
    });
    const summaries = fake.count('status.getSummary');
    const branches = fake.count('branch.list');

    await shell.repo.refs.switchBranch('feature');

    expect(fake.last('branch.switch')).toEqual({ session: 's1', name: 'feature' });
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
    expect(fake.count('branch.list')).toBe(branches);
    expect(shell.repo.refs.currentBranch).toBe('feature');
    expect(shell.error).toBeNull();
  });

  it('リモートブランチへの切替はブランチ一覧も読み直す（ローカル枝が増える）', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { isHead: true })];
    });
    const branches = fake.count('branch.list');

    await shell.repo.refs.switchBranch('origin/feature/x');

    expect(fake.count('branch.list')).toBe(branches + 1);
    expect(shell.repo.refs.branches.map((b) => b.shortName)).toContain('feature/x');
  });

  it('作成に成功すると true を返し、作ったブランチが一覧に出る', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { isHead: true })];
    });
    const branches = fake.count('branch.list');
    shell.openCreateBranch();
    expect(shell.createBranchOpen).toBe(true);

    expect(await shell.repo.refs.createBranch('obana/topic', 'main')).toBe(true);

    expect(fake.last('branch.create')).toEqual({ session: 's1', name: 'obana/topic', startPoint: 'main' });
    expect(fake.count('branch.list')).toBe(branches + 1);
    expect(shell.repo.refs.branches.map((b) => b.shortName)).toContain('obana/topic');
  });

  it('作成が失敗したら false を返して失敗を見せ、一覧は読み直さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.fail('branch.create', gitFailed('同名のブランチが既に存在します'));
    });
    const branches = fake.count('branch.list');
    expect(await shell.repo.refs.createBranch('main', 'main')).toBe(false);
    expect(shell.error?.message).toBe('同名のブランチが既に存在します');
    expect(fake.count('branch.list')).toBe(branches);
  });

  it('今いるブランチが作成の起点。detached HEAD では作成ダイアログを開かない', async () => {
    const { shell } = await boot();
    expect(shell.repo.refs.currentBranch).toBe('main');

    const { shell: detached } = await boot((f) => {
      f.repo('s1').head = { oid: 'abc', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });
    detached.openCreateBranch();
    expect(detached.repo.refs.currentBranch).toBeNull();
    expect(detached.createBranchOpen).toBe(false);
  });

  it('未マージのブランチの削除は確認を経て、承認後に一覧を読み直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { isHead: true }), branch('topic')];
      f.requireConfirmation('branch.delete', 'delete-unmerged-branch');
    });
    await shell.repo.refs.deleteBranch('topic');
    expect(shell.pendingConfirmation?.confirmation.action).toBe('delete-unmerged-branch');
    expect(shell.repo.refs.branches).toHaveLength(2);

    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['branch.delete']);
    expect(shell.repo.refs.branches.map((b) => b.shortName)).toEqual(['main']);
  });
});

describe('マージ（対応表 #35）', () => {
  it('確認を求められたら内容を持ち、承認で続きを実行し、ブランチ一覧を読み直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.requireConfirmation('branch.merge', 'merge-branch');
    });
    const branches = fake.count('branch.list');

    await shell.repo.refs.mergeBranch('topic');
    expect(shell.pendingConfirmation?.confirmation.action).toBe('merge-branch');
    expect(fake.count('branch.list')).toBe(branches);

    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['branch.merge']);
    expect(shell.pendingConfirmation).toBeNull();
    expect(fake.count('branch.list')).toBe(branches + 1);
  });

  it('確認が不要な構成でもブランチ一覧を読み直す', async () => {
    const { shell, fake } = await boot();
    const branches = fake.count('branch.list');
    await shell.repo.refs.mergeBranch('topic');
    expect(shell.pendingConfirmation).toBeNull();
    expect(fake.count('branch.list')).toBe(branches + 1);
  });

  it('競合で失敗しても一覧を読み直して競合ファイルを出す。ブランチ一覧までは読み直さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.fail('branch.merge', gitFailed('コンフリクトが発生しました。競合を解決してください。'), {
        mutate: (repo) => {
          repo.changes = [entry('a.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
        },
      });
    });
    const summaries = fake.count('status.getSummary');
    const branches = fake.count('branch.list');

    await shell.repo.refs.mergeBranch('topic');
    await settle();

    expect(shell.error?.message).toContain('コンフリクトが発生しました');
    expect(fake.count('status.getSummary')).toBe(summaries + 1);
    expect(fake.count('branch.list')).toBe(branches);
    expect(shell.repo.tree.changes.entries.map((e) => e?.path)).toEqual(['a.txt']);
  });

  it('キャンセルすると続きを実行しない', async () => {
    const { shell, fake } = await boot((f) => {
      f.requireConfirmation('branch.merge', 'merge-branch');
    });
    await shell.repo.refs.mergeBranch('topic');
    shell.cancelConfirmation();
    expect(shell.pendingConfirmation).toBeNull();
    expect(fake.confirmed()).toEqual([]);
    expect(fake.count('branch.merge')).toBe(1);
  });

  it('マージをキャンセルするは確認を経て送り直す', async () => {
    const { shell, fake } = await boot((f) => {
      f.requireConfirmation('branch.abortMerge', 'abort-merge');
    });
    await shell.repo.refs.abortMerge();
    expect(shell.pendingConfirmation?.confirmation.action).toBe('abort-merge');
    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['branch.abortMerge']);
  });
});

describe('リモートの操作（対応表 #22〜#25）', () => {
  it('フェッチはリモート名を渡し、ブランチ一覧も読み直す（ahead/behind が変わる）', async () => {
    const { shell, fake } = await boot();
    const branches = fake.count('branch.list');
    await shell.repo.refs.fetch('origin');
    expect(fake.last('remote.fetch')).toEqual({ session: 's1', remote: 'origin' });
    expect(fake.count('branch.list')).toBe(branches + 1);
    expect(shell.error).toBeNull();
  });

  it('プルはセッション id だけを渡す', async () => {
    const { shell, fake } = await boot();
    await shell.repo.refs.pull();
    expect(fake.last('remote.pull')).toEqual({ session: 's1' });
  });

  it('プルが競合で失敗したときはブランチ一覧まで読み直す（fetch の分だけ追跡枝が動く）', async () => {
    const { shell, fake } = await boot((f) => {
      f.fail('remote.pull', gitFailed('コンフリクトが発生しました。'), {
        mutate: (repo) => {
          repo.changes = [entry('a.txt')];
        },
      });
    });
    const branches = fake.count('branch.list');
    await shell.repo.refs.pull();
    await settle();
    expect(fake.count('branch.list')).toBe(branches + 1);
    expect(shell.repo.tree.changes.entries.map((e) => e?.path)).toEqual(['a.txt']);
  });

  it('上流の無いブランチのプッシュは setUpstream つきで送る（対応表 #25）。成功なら true', async () => {
    const { shell, fake } = await boot();
    expect(await shell.repo.refs.push('origin', 'feature', true)).toBe(true);
    expect(fake.last('remote.push')).toEqual({ session: 's1', remote: 'origin', branch: 'feature', setUpstream: true });
  });

  it('プッシュに失敗したら false（ダイアログを閉じずに試し直せる）', async () => {
    const { shell, fake } = await boot((f) => {
      f.fail('remote.push', gitFailed('リモートに新しいコミットがあります'));
    });
    shell.openPushDialog();
    expect(shell.pushDialogOpen).toBe(true);
    expect(await shell.repo.refs.push('origin', 'main', false)).toBe(false);
    expect(shell.pushDialogOpen).toBe(true);
    expect(shell.error?.message).toBe('リモートに新しいコミットがあります');
    expect(fake.count('remote.push')).toBe(1);
  });

  it('リモート一覧はタブを読んだときに取る。リモートが無ければプッシュのダイアログを開かない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').remotes = ['origin', 'upstream'];
    });
    expect(shell.repo.refs.remotes).toEqual(['origin', 'upstream']);
    expect(fake.count('remote.list')).toBe(1);

    const { shell: none } = await boot((f) => {
      f.repo('s1').remotes = [];
    });
    none.openPushDialog();
    expect(none.pushDialogOpen).toBe(false);
  });
});

describe('HEAD の件名（リポジトリタブに出す）', () => {
  it('status 由来のブランチ名で一覧を引き、件名を返す', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').branches = [
        branch('main', { isHead: true, oid: 'aaa', subject: 'main の件名' }),
        branch('other', { oid: 'bbb', subject: 'other の件名' }),
      ];
      f.repo('s1').head = { oid: 'aaa', branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };
    });
    expect(shell.repo.refs.headSubject).toBe('main の件名');
  });

  it('一覧の isHead が古くても、status が指すブランチの件名を出す', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').branches = [
        branch('main', { isHead: true, oid: 'aaa', subject: '古い HEAD の件名' }),
        branch('feature', { oid: 'bbb', subject: '切り替えた先の件名' }),
      ];
      f.repo('s1').head = { oid: 'bbb', branch: 'feature', detached: false, upstream: null, ahead: 0, behind: 0 };
    });
    expect(shell.repo.refs.headSubject).toBe('切り替えた先の件名');
  });

  it('detached HEAD では oid の一致で探し、どの先端でもなければ null', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { oid: 'ccc', subject: 'その位置の件名' })];
      f.repo('s1').head = { oid: 'ccc', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });
    expect(shell.repo.refs.headSubject).toBe('その位置の件名');

    const { shell: nowhere } = await boot((f) => {
      f.repo('s1').branches = [branch('main', { oid: 'aaa' })];
      f.repo('s1').head = { oid: 'zzz', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });
    expect(nowhere.repo.refs.headSubject).toBeNull();
  });

  it('コミットがまだ無いリポジトリでは null', async () => {
    const { shell } = await boot((f) => {
      f.repo('s1').head = { oid: null, branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };
    });
    expect(shell.repo.refs.headSubject).toBeNull();
  });
});

describe('SSH 鍵（リポジトリ別）', () => {
  it('選んだ鍵をこのタブのリポジトリに保存する。git は動かさない', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    fake.pickFileResult = 'C:/Users/me/.ssh/id_ed25519';

    await shell.repo.refs.pickSshKey();

    expect(fake.last('settings.pickFile')).toEqual({ kind: 'ssh-private-key' });
    // リポジトリはセッション id で指す（renderer からパスを渡さない）
    expect(fake.last('settings.setSshKey')).toEqual({ session: 's1', keyPath: 'C:/Users/me/.ssh/id_ed25519' });
    expect(shell.repo.refs.sshKeyPath).toBe('C:/Users/me/.ssh/id_ed25519');
    expect(fake.since(mark)).toEqual(['settings.pickFile', 'settings.setSshKey']);
  });

  it('鍵はリポジトリごとに独立して見える', async () => {
    const { shell, fake } = await boot();
    fake.pickFileResult = 'C:/keys/one';
    await shell.repo.refs.pickSshKey();

    await shell.activate('s2');
    expect(shell.repo.refs.sshKeyPath).toBeNull();
    fake.pickFileResult = 'C:/keys/two';
    await shell.repo.refs.pickSshKey();
    expect(shell.repo.refs.sshKeyPath).toBe('C:/keys/two');

    await shell.activate('s1');
    expect(shell.repo.refs.sshKeyPath).toBe('C:/keys/one');
  });

  it('選ぶだけ（クローンの入力欄用）は保存しない。「使わない」は null を送る', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    fake.pickFileResult = 'C:/keys/for-clone';
    expect(await shell.pickSshKeyPath()).toBe('C:/keys/for-clone');
    expect(fake.since(mark)).toEqual(['settings.pickFile']);
    expect(shell.repo.refs.sshKeyPath).toBeNull();

    await shell.repo.refs.setSshKeyPath(null);
    expect(fake.last('settings.setSshKey')).toEqual({ session: 's1', keyPath: null });
  });
});

describe('ブランチペインの展開状態（リポジトリ別）', () => {
  it('先に画面へ反映してから保存する。$state の Proxy が来ても素の配列で送る', async () => {
    const { shell, fake } = await boot();
    fake.hold('settings.setBranchExpanded');
    const pending = shell.repo.refs.setBranchExpanded(new Proxy(['local:obana'], {}));
    expect(shell.repo.refs.branchExpanded).toEqual(['local:obana']);
    fake.release('settings.setBranchExpanded');
    await pending;
    expect(shell.error).toBeNull();
    expect(fake.last('settings.setBranchExpanded')).toEqual({ session: 's1', expanded: ['local:obana'] });
  });

  it('保存できなかったら見た目を戻し、失敗を見せる（表示範囲はタブのまま）', async () => {
    const { shell, fake } = await boot();
    fake.fail('settings.setBranchExpanded', { kind: 'internal', message: '設定ファイルを書けません' });

    await shell.repo.refs.setBranchExpanded(['local:obana']);

    expect(shell.repo.refs.branchExpanded).toEqual([]);
    expect(shell.errorLog.map((e) => e.message)).toEqual(['設定ファイルを書けません']);
    expect(shell.showCommandLog).toBe(true);
    expect(shell.commandLogScope).toBe('tab');
  });

  it('IPC が投げても見た目を戻し、履歴に残す', async () => {
    const { shell, fake } = await boot();
    fake.throwOn('settings.setBranchExpanded', new Error('設定を保存できませんでした'));
    await shell.repo.refs.setBranchExpanded(['local:obana']);
    expect(shell.repo.refs.branchExpanded).toEqual([]);
    expect(shell.error?.message).toContain('設定を保存できませんでした');
    expect(shell.errorLog.map((e) => e.message)).toContain('設定を保存できませんでした');
  });

  it('タブが無ければ何もしない', async () => {
    const { shell, fake } = await boot((f) => {
      f.sessions = [];
      f.activeId = null;
    });
    await shell.repo.refs.setBranchExpanded(['local:feature']);
    expect(fake.count('settings.setBranchExpanded')).toBe(0);
    expect(shell.errorLog).toHaveLength(0);
  });

  it('現在のブランチへの経路は、タブ × ブランチごとに一度だけ自動で開く', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').head = { ...f.repo('s1').head, branch: 'feature/ui' };
      f.repo('s1').branches = [branch('feature/ui', { isHead: true })];
    });
    await settle();
    expect(fake.count('settings.setBranchExpanded')).toBe(1);
    expect(shell.repo.refs.branchExpanded.length).toBeGreaterThan(0);

    // 利用者が畳み直しても、読み直しで開き直さない
    await shell.repo.refs.setBranchExpanded([]);
    fake.advance('s1', ['status', 'branches']);
    await settle();
    expect(shell.repo.refs.branchExpanded).toEqual([]);
    expect(fake.count('settings.setBranchExpanded')).toBe(2);
  });
});

describe('コミット情報（対応表 #42〜#44）', () => {
  it('このタブのものを読む。タブが無ければ git を動かさない', async () => {
    const { shell, fake } = await boot();
    await shell.repo.refs.loadGitIdentity();
    expect(fake.last('settings.getIdentity')).toEqual({ session: 's1' });
    expect(shell.repo.refs.gitIdentity?.name.value).toBe('Local Name');

    const { shell: empty, fake: emptyFake } = await boot((f) => {
      f.sessions = [];
      f.activeId = null;
    });
    const mark = emptyFake.mark();
    await empty.repo.refs.loadGitIdentity();
    expect(emptyFake.since(mark)).toEqual([]);
    expect(empty.repo.refs.gitIdentity).toBeNull();
  });

  it('変えたキーだけを送る（両方同じなら何も呼ばない）', async () => {
    const { shell, fake } = await boot();
    await shell.repo.refs.loadGitIdentity();
    const mark = fake.mark();

    expect(await shell.repo.refs.saveGitIdentity('Local Name', 'local@example.invalid')).toBe(true);
    expect(fake.since(mark)).toEqual([]);

    await shell.repo.refs.saveGitIdentity('別の名前', 'local@example.invalid');
    expect(fake.last('settings.setIdentity')).toEqual({ session: 's1', name: '別の名前', email: null });
  });

  it('継承していた項目は、同じ文字でも変更として送り、読み直さずにローカル値として進める', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').identity = {
        name: { value: 'Global Name', scope: 'inherited' },
        email: { value: 'global@example.invalid', scope: 'inherited' },
      };
    });
    await shell.repo.refs.loadGitIdentity();
    await shell.repo.refs.saveGitIdentity('Global Name', 'global@example.invalid');

    expect(fake.last('settings.setIdentity')).toEqual({ session: 's1', name: 'Global Name', email: 'global@example.invalid' });
    expect(shell.repo.refs.gitIdentity?.name).toEqual({ value: 'Global Name', scope: 'local' });
    expect(fake.count('settings.getIdentity')).toBe(1);
  });

  it('保存に失敗したら状態を進めず失敗を見せる', async () => {
    const { shell, fake } = await boot();
    await shell.repo.refs.loadGitIdentity();
    fake.fail('settings.setIdentity', { kind: 'internal', message: '名前を「-」で始めることはできません。' });

    expect(await shell.repo.refs.saveGitIdentity('-weird', 'local@example.invalid')).toBe(false);
    expect(shell.error?.message).toContain('-');
    expect(shell.repo.refs.gitIdentity?.name.value).toBe('Local Name');
  });
});
