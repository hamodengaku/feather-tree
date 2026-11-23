import { describe, expect, it } from 'vitest';
import { TabActivity } from '../src/lib/tabActivity.js';
import { boot, entry, gitFailed, logEntry, settle } from './fakeApi.js';

/*
 * アプリ全体の状態（AppShell）。タブの一覧・好みとレイアウト・ダイアログ・失敗の履歴・実行ログ・実行中のコマンド。
 * タブ 1 枚ぶんの読み直しの規則は repoSync.test.ts。
 */

describe('起動', () => {
  it('環境・好み・レイアウト・タブの一覧を取り、見えているタブの一覧を読む', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').changes = [entry('a.txt'), entry('b.txt', { kind: 'untracked', worktree: '?' })];
      f.repo('s1').staged = [entry('c.txt', { staged: 'M' })];
    });

    expect(shell.environment?.gitPath).toBe('C:/git/git.exe');
    expect(shell.preferences?.theme).toBe('classic-dark');
    expect(shell.layout?.viewMode).toBe('diff');
    expect(shell.sessions).toHaveLength(2);
    expect(shell.activeId).toBe('s1');
    expect(shell.repo.tree.staged.total).toBe(1);
    expect(shell.repo.tree.changes.total).toBe(2);
    expect(shell.repo.tree.all.total).toBe(3);
    // ステージ済み・変更・1 パス 1 行（Stash 保存モード用）の 3 つ。どれも git は動かない
    expect(fake.count('status.getPage')).toBe(3);
    // 見えていないタブは読まない
    expect(fake.inputs('status.getSummary')).toEqual([{ session: 's1' }]);
    expect(shell.repoOf('s2')?.loaded).toBe(false);
  });

  it('git が無い環境では gitPath が null になる', async () => {
    const { shell } = await boot((f) => {
      f.environment = { gitPath: null, gitSource: null, gitVersion: null, sshPath: null, warning: 'git が見つかりません' };
    });
    expect(shell.environment?.gitPath).toBeNull();
    expect(shell.environment?.warning).toContain('git が見つかりません');
  });

  it('タブが無ければ、空の状態を見せる（null にならない）', async () => {
    const { shell, fake } = await boot((f) => {
      f.sessions = [];
      f.activeId = null;
    });
    expect(shell.repo.id).toBeNull();
    expect(shell.repo.tree.summary).toBeNull();
    expect(fake.count('status.getSummary')).toBe(0);
  });
});

describe('レイアウト', () => {
  it('寸法は範囲に収めて保存し、先に画面へ反映する', async () => {
    const { shell, fake } = await boot();

    await shell.setSize('branchPaneWidth', 300);
    expect(fake.last('layout.update')).toEqual({ patch: { branchPaneWidth: 300 } });
    expect(shell.layout?.branchPaneWidth).toBe(300);

    await shell.setSize('branchPaneWidth', 1);
    expect(shell.layout?.branchPaneWidth).toBe(120);
    await shell.setSize('branchPaneWidth', 99999);
    expect(shell.layout?.branchPaneWidth).toBe(1200);

    for (const [key, min, max] of [
      ['branchLocalHeight', 80, 4000],
      ['commandLogHeight', 120, 800],
      ['stagedHeight', 80, 4000],
    ] as const) {
      await shell.setSize(key, 250);
      expect(shell.layout?.[key]).toBe(250);
      await shell.setSize(key, 1);
      expect(shell.layout?.[key]).toBe(min);
      await shell.setSize(key, 99999);
      expect(shell.layout?.[key]).toBe(max);
    }
  });

  it('作業ツリーと差分の比率は 0.1〜0.9 に収める', async () => {
    const { shell, fake } = await boot();
    await shell.setCenterRatio(0.6);
    expect(fake.last('layout.update')).toEqual({ patch: { centerRatio: 0.6 } });
    await shell.setCenterRatio(0);
    expect(shell.layout?.centerRatio).toBe(0.1);
    await shell.setCenterRatio(1);
    expect(shell.layout?.centerRatio).toBe(0.9);
  });

  it('ブランチペインの畳みを保存する', async () => {
    const { shell, fake } = await boot();
    await shell.setBranchPaneCollapsed(true);
    expect(fake.last('layout.update')).toEqual({ patch: { branchPaneCollapsed: true } });
    expect(shell.layout?.branchPaneCollapsed).toBe(true);
    await shell.setBranchPaneCollapsed(false);
    expect(shell.layout?.branchPaneCollapsed).toBe(false);
  });

  it('レイアウトを読む前の寸法は表の既定値', async () => {
    const { shell } = await boot((f) => {
      f.fail('layout.get', { kind: 'internal', message: '読めません' });
    });
    expect(shell.layout).toBeNull();
    expect(shell.sizeOf('stagedHeight')).toBe(180);
  });

  /*
   * 遅れて届いた応答で、後から積んだ手元の変更を巻き戻さない（旧い「設定の書き込み（送ったキーだけを重ねる）」）。
   * 症状は「ペイン幅をドラッグするたびに別の値が戻る」。
   */
  it('遅い寸法の応答が、後から書いた畳みの状態を巻き戻さない', async () => {
    const { shell, fake } = await boot();
    fake.hold('layout.update');

    const width = shell.setSize('branchPaneWidth', 300);
    const collapsed = shell.setBranchPaneCollapsed(true);
    expect(shell.layout?.branchPaneWidth).toBe(300);
    expect(shell.layout?.branchPaneCollapsed).toBe(true);

    fake.release('layout.update');
    await Promise.all([width, collapsed]);

    expect(shell.layout?.branchPaneWidth).toBe(300);
    expect(shell.layout?.branchPaneCollapsed).toBe(true);
  });

  it('保存できなくても画面は戻さず、履歴に残すだけ（パネルは開かない）', async () => {
    const { shell, fake } = await boot();
    fake.fail('layout.update', { kind: 'internal', message: 'レイアウトを書けません' });

    await shell.setSize('stagedHeight', 250);

    expect(shell.layout?.stagedHeight).toBe(250);
    expect(shell.errorLog.map((e) => e.message)).toEqual(['レイアウトを書けません']);
    expect(shell.errorLog[0]?.sessionId).toBeNull();
    expect(shell.showCommandLog).toBe(false);
    expect(shell.error).toBeNull();
  });
});

describe('実行ログ', () => {
  it('パネルを開くと main の保持分を取り直す（閉じるときは取らない）', async () => {
    const { shell, fake } = await boot((f) => {
      f.commandLogEntries = [logEntry(1, 's1')];
    });

    await shell.toggleCommandLog();
    expect(shell.showCommandLog).toBe(true);
    expect(fake.last('diagnostics.commandLog')).toEqual({ limit: 500 });
    expect(shell.commandLog.map((e) => e.seq)).toEqual([1]);

    await shell.toggleCommandLog();
    expect(shell.showCommandLog).toBe(false);
    expect(fake.count('diagnostics.commandLog')).toBe(1);
  });

  it('追記通知で先頭に増え、同じ seq は二重に入れない', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandLogged', logEntry(1, 's1'));
    fake.emit('commandLogged', logEntry(2, 's1', ['diff', 'a.txt']));
    expect(shell.commandLog.map((e) => e.seq)).toEqual([2, 1]);

    fake.commandLogEntries = [logEntry(2, 's1', ['diff', 'a.txt']), logEntry(1, 's1')];
    await shell.reloadCommandLog();
    fake.emit('commandLogged', logEntry(2, 's1', ['diff', 'a.txt']));
    expect(shell.commandLog.map((e) => e.seq)).toEqual([2, 1]);
  });

  it('既定はアクティブなタブの実行だけ。「すべて」はタブに属さない実行も含む', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandLogged', logEntry(1, 's1'));
    fake.emit('commandLogged', logEntry(2, 's2'));
    fake.emit('commandLogged', logEntry(3, null, ['clone']));

    expect(shell.visibleCommandLog.map((e) => e.seq)).toEqual([1]);
    await shell.activate('s2');
    expect(shell.visibleCommandLog.map((e) => e.seq)).toEqual([2]);
    shell.setCommandLogScope('all');
    expect(shell.visibleCommandLog.map((e) => e.seq)).toEqual([3, 2, 1]);
  });

  it('タブが無いとき、既定では空で、すべてのリポジトリではクローンの記録が見える', async () => {
    const { shell, fake } = await boot((f) => {
      f.sessions = [];
      f.activeId = null;
    });
    fake.emit('commandLogged', logEntry(1, null, ['clone']));
    expect(shell.visibleCommandLog).toEqual([]);
    shell.setCommandLogScope('all');
    expect(shell.visibleCommandLog.map((e) => e.seq)).toEqual([1]);
  });
});

describe('失敗の見せ方', () => {
  it('タブが無いときに開くのが失敗すると、パネルを開き、表示範囲を広げてエラータブに中身を出す', async () => {
    const { shell } = await boot((f) => {
      f.sessions = [];
      f.activeId = null;
      f.fail('session.pickAndCreate', {
        kind: 'not-a-repository',
        message: 'git リポジトリではありません。',
        detail: 'fatal: not a git repository',
      });
    });
    expect(shell.showCommandLog).toBe(false);

    await shell.openRepository();

    expect(shell.showCommandLog).toBe(true);
    expect(shell.commandLogView).toBe('errors');
    // タブに属さない失敗は既定の絞り込みでは落ちる。開いた先が空にならないよう広げる
    expect(shell.commandLogScope).toBe('all');
    expect(shell.visibleErrorLog.map((e) => e.message)).toEqual(['git リポジトリではありません。']);
  });

  it('アクティブなタブの失敗なら、表示範囲は広げない（利用者の絞り込みを壊さない）', async () => {
    const { shell, fake } = await boot();
    fake.fail('remote.fetch', gitFailed('取得できません'));

    await shell.repo.refs.fetch('origin');

    expect(shell.showCommandLog).toBe(true);
    expect(shell.commandLogView).toBe('errors');
    expect(shell.commandLogScope).toBe('tab');
    expect(shell.visibleErrorLog.map((e) => e.message)).toEqual(['取得できません']);
  });

  it('パネルで実行ログを見ている最中に失敗すると、エラータブへ切り替わる', async () => {
    const { shell, fake } = await boot();
    await shell.toggleCommandLog();
    expect(shell.commandLogView).toBe('log');
    fake.fail('remote.fetch', gitFailed('取得できません'));

    await shell.repo.refs.fetch('origin');

    expect(shell.showCommandLog).toBe(true);
    expect(shell.commandLogView).toBe('errors');
  });

  it('始めた覚えの無い失敗（log）はパネルを開かず、タブに属さなければ「すべて」でだけ出る', async () => {
    const { shell, fake } = await boot();
    fake.fail('layout.update', { kind: 'internal', message: 'レイアウトを書けません' });

    await shell.setBranchPaneCollapsed(true);

    expect(shell.errorLog).toHaveLength(1);
    expect(shell.showCommandLog).toBe(false);
    expect(shell.commandLogView).toBe('log');
    expect(shell.visibleErrorLog).toHaveLength(0);
    shell.setCommandLogScope('all');
    expect(shell.visibleErrorLog).toHaveLength(1);
  });

  it('表示範囲は失敗にも効き、すべてにすると他のタブの失敗も出る', async () => {
    const { shell, fake } = await boot();
    await shell.activate('s2');
    fake.fail('remote.fetch', gitFailed('s2 で失敗'));
    await shell.repo.refs.fetch('origin');

    await shell.activate('s1');
    expect(shell.visibleErrorLog).toHaveLength(0);
    shell.setCommandLogScope('all');
    expect(shell.visibleErrorLog.map((e) => e.message)).toEqual(['s2 で失敗']);
  });

  it('git の失敗は原文つきで持ち、閉じられる', async () => {
    const { shell, fake } = await boot();
    fake.fail('worktree.stage', gitFailed('失敗しました', 'fatal: something'));

    await shell.repo.tree.stage({ kind: 'all' });

    expect(shell.error?.message).toBe('失敗しました');
    expect(shell.error?.detail).toBe('fatal: something');
    shell.dismissError();
    expect(shell.error).toBeNull();
  });
});

describe('失敗の履歴', () => {
  it('次の操作を始めると直近の失敗は消えるが、履歴には残る', async () => {
    const { shell, fake } = await boot();
    fake.fail('worktree.stage', gitFailed('失敗しました', 'fatal: something'));

    await shell.repo.tree.stage({ kind: 'all' });
    expect(shell.error?.message).toBe('失敗しました');
    expect(shell.errorLog).toHaveLength(1);
    expect(shell.errorLog[0]?.sessionId).toBe('s1');
    expect(shell.errorLog[0]?.detail).toBe('fatal: something');
    expect(typeof shell.errorLog[0]?.at).toBe('number');

    await shell.repo.tree.unstage({ kind: 'all' });
    expect(shell.error).toBeNull();
    expect(shell.errorLog.map((e) => e.message)).toEqual(['失敗しました']);
  });

  it('新しい順に並び、id は重ならない。上限を超えた分は捨てる', async () => {
    const { shell, fake } = await boot();
    fake.fail('worktree.stage', gitFailed('失敗しました'));
    for (let i = 0; i < 55; i += 1) await shell.repo.tree.stage({ kind: 'all' });

    expect(shell.errorLog).toHaveLength(50);
    const ids = shell.errorLog.map((e) => e.id);
    expect(new Set(ids).size).toBe(50);
    expect(ids[0]).toBeGreaterThan(ids[49] ?? 0);
  });

  it('履歴は明示的に消せる（直近の失敗とは独立）', async () => {
    const { shell, fake } = await boot();
    fake.fail('worktree.stage', gitFailed('失敗しました'));
    await shell.repo.tree.stage({ kind: 'all' });
    shell.clearErrorLog();
    expect(shell.errorLog).toEqual([]);
    expect(shell.error?.message).toBe('失敗しました');
  });

  it('投げられた失敗も見せる（押したのに何も起きない、を作らない）', async () => {
    const { shell, fake } = await boot();
    fake.throwOn('remote.pull', new Error('IPC が切れました'));
    await shell.repo.refs.pull();
    expect(shell.error).toEqual({ kind: 'internal', message: 'IPC が切れました' });
    expect(shell.busy).toBe(false);
  });
});

describe('busy（並行する操作）', () => {
  it('並行する 2 つの操作で busy が正しく上がり下がりする', async () => {
    const { shell, fake } = await boot();
    fake.hold('remote.fetch');

    const fetching = shell.repo.refs.fetch('origin');
    await settle();
    expect(shell.busy).toBe(true);

    // 先に終わる別の操作が、まだ走っている fetch の busy を解除してはいけない
    await shell.repo.tree.openTerminal();
    expect(shell.busy).toBe(true);

    fake.release('remote.fetch');
    await fetching;
    expect(shell.busy).toBe(false);
  });

  it('リポジトリを開いている間は busy になる', async () => {
    const { shell, fake } = await boot();
    fake.hold('session.load');
    const opening = shell.openRepository();
    await settle();
    expect(shell.busy).toBe(true);
    fake.release('session.load');
    await opening;
    expect(shell.busy).toBe(false);
  });
});

describe('タブ', () => {
  it('ドラッグ中は表示順だけを変え、IPC は呼ばない。確定で順序を送る', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    shell.reorderTabs(['s2', 's1']);
    expect(shell.sessions.map((s) => s.id)).toEqual(['s2', 's1']);
    expect(fake.since(mark)).toEqual([]);

    await shell.commitTabOrder();
    expect(fake.last('session.reorder')).toEqual({ order: ['s2', 's1'] });
  });

  it('タブを閉じたら、その状態を捨てて一覧を取り直す', async () => {
    const { shell, fake } = await boot();
    await shell.closeTab('s1');
    expect(fake.last('session.close')).toEqual({ session: 's1' });
    expect(shell.sessions.map((s) => s.id)).toEqual(['s2']);
    expect(shell.activeId).toBe('s2');
    expect(shell.repoOf('s1')).toBeNull();
    expect(shell.repo.loaded).toBe(true);
  });
});

/*
 * リポジトリを開く経路。巨大リポジトリでは読み込みに数十秒かかるので、タブを先に立てて、
 * アクティブにしてから読み込む（その間の git がコマンドバーに映るように）。
 */
describe('リポジトリを開く（タブを先に立てる）', () => {
  it('読み込みが終わる前にタブが立ち、アクティブになり、読み込み帯が出る', async () => {
    const { shell, fake } = await boot();
    fake.hold('session.load');

    const opening = shell.openRepository();
    await settle();
    expect(shell.sessions.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(shell.activeId).toBe('s3');
    expect(shell.isUpdating('s3')).toBe(true);
    expect(shell.isUpdating('s1')).toBe(false);

    // 読み込み中に走る git は、新しいタブのものとしてコマンドバーに映る
    fake.emit('commandStart', { sessionId: 's3', opId: 's3:1', args: ['status'], activity: 'state' });
    expect(shell.runningCommand?.args).toEqual(['status']);
    fake.emit('commandEnd', { opId: 's3:1' });

    fake.release('session.load');
    await opening;
    expect(shell.isUpdating('s3')).toBe(false);
    expect(shell.repo.loaded).toBe(true);
  });

  it('タブを立ててから読み込む順序で呼ぶ', async () => {
    const { shell, fake } = await boot();
    await shell.openRepository();
    const names = fake.calls.map((c) => c.name);
    expect(names.indexOf('session.load')).toBeGreaterThan(names.indexOf('session.pickAndCreate'));
    expect(fake.last('session.load')).toEqual({ session: 's3' });
  });

  it('キャンセルされたらタブは増えない', async () => {
    const { shell, fake } = await boot((f) => {
      f.pickResult = null;
    });
    await shell.openRepository();
    expect(shell.sessions).toHaveLength(2);
    expect(shell.activeId).toBe('s1');
    expect(fake.count('session.load')).toBe(0);
  });

  it('既に開いているリポジトリを選んだらタブを増やさず切り替える', async () => {
    const { shell, fake } = await boot((f) => {
      f.pickResult = { id: 's2', root: 'D:/repo-two', displayName: 'repo-two' };
    });
    await shell.openRepository();
    expect(shell.sessions).toHaveLength(2);
    expect(shell.activeId).toBe('s2');
    expect(fake.count('session.activate')).toBe(1);
  });
});

/*
 * 読み込み帯の発動条件（docs/01-architecture.md 8 章）。時間の規則は tabActivity.test.ts で確かめるので、
 * ここでは 0 にして「いつ・どのタブに立つか」だけを見る（遅延を確かめるときだけ長い遅延にする）。
 */
describe('タブの読み込み帯（発動条件）', () => {
  it('未読込のタブへ切り替えると、main の応答より先に切り替わって帯が出る', async () => {
    const { shell, fake } = await boot();
    fake.hold('session.activate');

    const switching = shell.activate('s2');
    await settle();
    expect(shell.activeId).toBe('s2');
    expect(shell.isUpdating('s2')).toBe(true);
    expect(shell.isUpdating('s1')).toBe(false);

    fake.release('session.activate');
    await switching;
    expect(shell.isUpdating('s2')).toBe(false);
  });

  it('読み込み済みのタブへの切替は遅延つき（すぐ終われば帯は出ない）。未読込なら遅延なしで出す', async () => {
    const { shell, fake } = await boot(undefined, {
      tabActivity: new TabActivity({ delayMs: 60_000, minMs: 0, graceMs: 0 }),
    });
    fake.hold('session.activate');
    const first = shell.activate('s2');
    await settle();
    // s2 はまだ一度も読んでいない
    expect(shell.isUpdating('s2')).toBe(true);
    fake.release('session.activate');
    await first;

    fake.hold('session.activate');
    const back = shell.activate('s1');
    await settle();
    expect(shell.isUpdating('s1')).toBe(false);
    fake.release('session.activate');
    await back;
    expect(shell.activeId).toBe('s1');
  });

  it('選択に伴う読み取り（view）では出さず、状態系（state）では出す', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandStart', { sessionId: 's1', opId: 's1:1', args: ['diff', 'a.txt'], activity: 'view' });
    fake.emit('commandStart', { sessionId: 's1', opId: 's1:2', args: ['show', 'abc1234'], activity: 'view' });
    expect(shell.isUpdating('s1')).toBe(false);

    fake.emit('commandStart', { sessionId: 's1', opId: 's1:3', args: ['status'], activity: 'state' });
    expect(shell.isUpdating('s1')).toBe(true);
    fake.emit('commandEnd', { opId: 's1:3' });
    expect(shell.isUpdating('s1')).toBe(false);
  });

  it('見えていないタブで走る git でも、そのタブに帯が出る', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandStart', { sessionId: 's2', opId: 's2:1', args: ['fetch', 'origin'], activity: 'state' });
    expect(shell.isUpdating('s2')).toBe(true);
    expect(shell.isUpdating('s1')).toBe(false);
    fake.emit('commandEnd', { opId: 's2:1' });
    expect(shell.isUpdating('s2')).toBe(false);
  });

  it('確認待ちの間は帯を出さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.repo('s1').staged = [entry('a.txt', { staged: 'M' })];
      f.requireConfirmation('worktree.commit', 'amend-pushed-commit');
    });
    shell.repo.tree.commitMessage = 'やり直す';
    shell.repo.tree.amend = true;

    await shell.repo.tree.commit();

    expect(shell.pendingConfirmation).not.toBeNull();
    expect(shell.isUpdating('s1')).toBe(false);
    expect(fake.confirmed()).toEqual([]);
  });

  it('タブを閉じたら帯も消す', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandStart', { sessionId: 's2', opId: 's2:1', args: ['fetch', 'origin'], activity: 'state' });
    expect(shell.isUpdating('s2')).toBe(true);
    await shell.closeTab('s2');
    expect(shell.isUpdating('s2')).toBe(false);
  });
});

describe('実行中の git コマンド（決定 26）', () => {
  it('開始で立ち、終了で消える', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandStart', { sessionId: 's1', opId: 's1:1', args: ['fetch', 'origin'] });
    expect(shell.runningCommand?.args).toEqual(['fetch', 'origin']);
    fake.emit('commandEnd', { opId: 's1:1' });
    expect(shell.runningCommand).toBeNull();
  });

  it('並行して走っているときは最後に始まったものを映す', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandStart', { sessionId: 's1', opId: 's1:1', args: ['status'] });
    fake.emit('commandStart', { sessionId: 's1', opId: 's1:2', args: ['diff', 'a.txt'] });
    expect(shell.runningCommand?.args).toEqual(['diff', 'a.txt']);
    fake.emit('commandEnd', { opId: 's1:2' });
    expect(shell.runningCommand?.args).toEqual(['status']);
  });

  it('他のタブで走っているものは映さないが、保持はしている', async () => {
    const { shell, fake } = await boot();
    fake.emit('commandStart', { sessionId: 's2', opId: 's2:1', args: ['status'] });
    expect(shell.runningCommand).toBeNull();
    expect(shell.runningCommands).toHaveLength(1);
  });
});

describe('ウィンドウ復帰時の更新', () => {
  it('モードの変更を保存する', async () => {
    const { shell, fake } = await boot();
    await shell.setRefocusUpdateMode('modal');
    expect(fake.last('settings.update')).toEqual({ patch: { refocusUpdateMode: 'modal' } });
    expect(shell.preferences?.refocusUpdateMode).toBe('modal');
  });

  it('modal の問い合わせを受けて待ち、承諾すると手動更新を呼ぶ', async () => {
    const { shell, fake } = await boot();
    fake.emit('focusRefreshPrompt', { sessionId: 's1' });
    expect(shell.focusRefreshPrompt).toEqual({ sessionId: 's1' });

    await shell.acceptFocusRefreshPrompt();
    expect(shell.focusRefreshPrompt).toBeNull();
    expect(fake.inputs('session.refresh')).toEqual([{ session: 's1', scope: 'full' }]);
  });

  it('しないを選ぶと更新しない。別タブ宛の問い合わせは無視する', async () => {
    const { shell, fake } = await boot();
    fake.emit('focusRefreshPrompt', { sessionId: 's1' });
    shell.dismissFocusRefreshPrompt();
    expect(shell.focusRefreshPrompt).toBeNull();
    fake.emit('focusRefreshPrompt', { sessionId: 's2' });
    expect(shell.focusRefreshPrompt).toBeNull();
    expect(fake.count('session.refresh')).toBe(0);
  });

  it('main が自発的に取り直したら（通知）、見えているタブの一覧を読み直す', async () => {
    const { shell, fake } = await boot();
    const before = fake.count('status.getSummary');
    fake.repo('s1').changes = [entry('external.txt')];
    fake.advance('s1', ['status']);
    await settle();
    expect(fake.count('status.getSummary')).toBe(before + 1);
    expect(shell.repo.tree.changes.entries.map((e) => e?.path)).toEqual(['external.txt']);
  });
});

/*
 * 「リポジトリを開く」のポップアップとクローン（対応表 #37）。
 * クローン後のタブの立ち方は、ローカルを開くときと同じ 2 段階。
 */
describe('リポジトリを開く口（ポップアップ）とクローン', () => {
  const request = { url: 'https://example.com/owner/cloned.git', parentDir: 'D:/work', name: 'cloned', mode: 'normal' as const };
  const hint = { id: 'destination-exists', title: '保存先に同じ名前のフォルダがあり、空ではありません', body: '戻る', commands: [] };

  it('ポップアップは位置を持って開き、閉じると null に戻る', async () => {
    const { shell } = await boot();
    shell.showOpenRepositoryMenu(12, 34);
    expect(shell.openRepoMenu).toEqual({ x: 12, y: 34 });
    shell.closeOpenRepositoryMenu();
    expect(shell.openRepoMenu).toBeNull();
  });

  it('成功してもダイアログは閉じず結果を出し、タブを立ててから読み込む', async () => {
    const { shell, fake } = await boot();
    shell.openCloneDialog();
    shell.confirmClone(request);

    await shell.cloneRepository(request);

    expect(shell.cloneDialogOpen).toBe(true);
    expect(shell.cloneConfirm).toEqual(request);
    expect(shell.cloneOutcome?.result).toBe('succeeded');
    expect(shell.cloning).toBe(false);
    expect(shell.error).toBeNull();
    expect(shell.sessions.map((s) => s.id)).toEqual(['s1', 's2', 's4']);
    expect(shell.activeId).toBe('s4');
    expect(fake.last('clone.run')).toEqual(request);
    const names = fake.calls.map((c) => c.name);
    expect(names.indexOf('session.load')).toBeGreaterThan(names.indexOf('clone.run'));
    expect(fake.last('session.load')).toEqual({ session: 's4' });

    shell.closeCloneDialog();
    expect(shell.cloneDialogOpen).toBe(false);
    expect(shell.cloneOutcome).toBeNull();
    expect(shell.cloneConfirm).toBeNull();
  });

  it('Proxy（$state の中身）を渡しても、IPC に送れる形に組み直して届ける', async () => {
    const { shell, fake } = await boot();
    shell.openCloneDialog();
    const proxied = new Proxy({ ...request }, {});
    expect(() => structuredClone(proxied)).toThrow();

    await shell.cloneRepository(proxied);

    expect(shell.error).toBeNull();
    expect(fake.last('clone.run')).toEqual(request);
  });

  it('入力検証の違反（ok: false）だけは失敗として見せ、結果は出さない', async () => {
    const { shell, fake } = await boot((f) => {
      f.fail('clone.run', { kind: 'internal', message: '保存先フォルダが見つかりません。' });
    });
    shell.openCloneDialog();
    shell.confirmClone(request);

    await shell.cloneRepository(request);

    expect(shell.cloneDialogOpen).toBe(true);
    expect(shell.cloneOutcome).toBeNull();
    expect(shell.error?.message).toContain('保存先フォルダ');
    expect(shell.sessions).toHaveLength(2);
    expect(fake.count('session.load')).toBe(0);
  });

  it('クローンできなかった（failed）ときは失敗にせず、ヒントを結果に持ち、入力へ戻れる', async () => {
    const { shell, fake } = await boot((f) => {
      f.cloneOutcome = { ...f.cloneOutcome, result: 'failed', session: null, hints: [hint] };
    });
    shell.openCloneDialog();
    shell.confirmClone(request);

    await shell.cloneRepository(request);

    expect(shell.error).toBeNull();
    expect(shell.cloneOutcome?.hints).toEqual([hint]);
    expect(shell.sessions).toHaveLength(2);
    expect(fake.count('session.load')).toBe(0);

    shell.backToCloneForm();
    expect(shell.cloneConfirm).toBeNull();
    expect(shell.cloneOutcome).toBeNull();
    expect(shell.cloneDialogOpen).toBe(true);
  });

  it('途中で失敗しても（partial）タブは立つ。入力へは戻れず、閉じるだけ', async () => {
    const { shell } = await boot((f) => {
      f.cloneOutcome = { ...f.cloneOutcome, result: 'partial', followUps: ['git fetch --unshallow'] };
    });
    shell.openCloneDialog();
    shell.confirmClone(request);
    await shell.cloneRepository(request);

    expect(shell.sessions.map((s) => s.id)).toContain('s4');
    shell.backToCloneForm();
    expect(shell.cloneConfirm).toEqual(request);
    expect(shell.cloneOutcome?.result).toBe('partial');
  });

  it('段階表はクローン中だけ映し、実行中は閉じられない。キャンセルは main へ 1 回だけ届く', async () => {
    const { shell, fake } = await boot();
    fake.hold('clone.run');
    shell.openCloneDialog();
    shell.confirmClone(request);
    const stages = [
      {
        id: 'clone-receive',
        label: 'データの受信',
        source: 'Receiving objects',
        group: 'clone' as const,
        step: 'clone',
        state: 'running' as const,
        percent: 45,
        current: 45,
        total: 100,
        detail: null,
        startedAt: 1,
        endedAt: null,
      },
    ];

    // 始まる前に届いたものは拾わない
    fake.emit('cloneProgress', { opId: 'clone:0', stages });
    expect(shell.cloneStages).toBeNull();

    const cloning = shell.cloneRepository(request);
    await settle();
    expect(shell.cloning).toBe(true);
    fake.emit('cloneProgress', { opId: 'clone:1', stages });
    expect(shell.cloneStages).toEqual(stages);

    shell.closeCloneDialog();
    expect(shell.cloneDialogOpen).toBe(true);

    await shell.cancelClone();
    await shell.cancelClone();
    expect(fake.count('clone.cancel')).toBe(1);
    expect(shell.cancellingClone).toBe(true);

    fake.release('clone.run');
    await cloning;
    expect(shell.cancellingClone).toBe(false);
    // 結果の段階表が空なら、届いていた表を残す
    expect(shell.cloneStages).toEqual(stages);
  });

  it('実行中でなければキャンセルは何もしない。保存先の選択をキャンセルしたら null', async () => {
    const { shell, fake } = await boot((f) => {
      f.clonePickResult = null;
    });
    await shell.cancelClone();
    expect(fake.count('clone.cancel')).toBe(0);
    expect(await shell.pickCloneDirectory()).toBeNull();
    expect(fake.count('clone.pickDirectory')).toBe(1);
  });

  it('決定で確認に進み（git は動かない）、戻ると入力に戻る。閉じると確認も消える', async () => {
    const { shell, fake } = await boot();
    shell.openCloneDialog();
    shell.confirmClone(request);
    expect(shell.cloneConfirm).toEqual(request);
    expect(fake.count('clone.run')).toBe(0);

    shell.backToCloneForm();
    expect(shell.cloneConfirm).toBeNull();
    expect(shell.cloneDialogOpen).toBe(true);

    shell.confirmClone(request);
    shell.closeCloneDialog();
    expect(shell.cloneDialogOpen).toBe(false);
    expect(shell.cloneConfirm).toBeNull();
  });

  it('実行中は確認から戻れない。終わった後も確認（結果）は残る', async () => {
    const { shell, fake } = await boot();
    fake.hold('clone.run');
    shell.openCloneDialog();
    shell.confirmClone(request);

    const cloning = shell.cloneRepository(request);
    await settle();
    shell.backToCloneForm();
    expect(shell.cloneConfirm).toEqual(request);

    fake.release('clone.run');
    await cloning;
    expect(shell.cloneConfirm).toEqual(request);
    expect(shell.cloneDialogOpen).toBe(true);
  });
});

describe('更新通知（決定 29）', () => {
  it('起動時に状態を取り、取りこぼしに備える', async () => {
    const { shell, fake } = await boot((f) => {
      f.updateState = { outcome: 'new-version', version: '9.9.9' };
    });
    expect(fake.count('update.getState')).toBe(1);
    expect(shell.updateState).toEqual({ outcome: 'new-version', version: '9.9.9' });
    expect(shell.hasUpdateAvailable).toBe(true);
  });

  it('自動確認の通知で状態が変わる', async () => {
    const { shell, fake } = await boot();
    expect(shell.hasUpdateAvailable).toBe(false);
    fake.emit('updateAvailable', { version: '2.0.0' });
    expect(shell.updateState).toEqual({ outcome: 'new-version', version: '2.0.0' });
    expect(shell.hasUpdateAvailable).toBe(true);
  });

  it('今すぐ確認は実行中の印を立ててから戻し、結果を反映する', async () => {
    const { shell, fake } = await boot((f) => {
      f.updateState = { outcome: 'new-version', version: '3.0.0' };
    });
    const pending = shell.checkForUpdatesNow();
    expect(shell.checkingUpdate).toBe(true);
    await pending;
    expect(shell.checkingUpdate).toBe(false);
    expect(fake.count('update.checkNow')).toBe(1);
    expect(shell.updateState.version).toBe('3.0.0');
  });

  it('ダウンロードページを開く。main へ URL や tag を渡さない', async () => {
    const { shell, fake } = await boot();
    await shell.openUpdateReleasePage();
    expect(fake.last('update.openReleasePage')).toEqual({});
  });

  it('この版は通知しない。バッジが下がる', async () => {
    const { shell, fake } = await boot((f) => {
      f.updateState = { outcome: 'new-version', version: '9.9.9' };
    });
    await shell.dismissUpdate();
    expect(fake.count('update.dismiss')).toBe(1);
    expect(shell.hasUpdateAvailable).toBe(false);
  });

  it('自動確認のオンオフを保存する', async () => {
    const { shell, fake } = await boot();
    await shell.setCheckForUpdates(false);
    expect(fake.last('settings.update')).toEqual({ patch: { checkForUpdates: false } });
    expect(shell.preferences?.checkForUpdates).toBe(false);
  });
});

describe('好み（設定ダイアログ）', () => {
  it('git.exe のパスを保存したら、検出結果を取り直す。自動探索に戻すときは null', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    await shell.setGitPath('C:/tools/git/cmd/git.exe');
    expect(fake.last('settings.update')).toEqual({ patch: { gitPath: 'C:/tools/git/cmd/git.exe' } });
    expect(shell.preferences?.gitPath).toBe('C:/tools/git/cmd/git.exe');
    expect(fake.since(mark)).toContain('app.getEnvironment');

    await shell.setGitPath(null);
    expect(fake.last('settings.update')).toEqual({ patch: { gitPath: null } });
  });

  it('git.exe を選ぶとそのまま保存する。キャンセルなら何も送らない', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    await shell.pickGitExecutable();
    expect(fake.since(mark)).toEqual(['settings.pickFile']);

    fake.pickFileResult = 'C:/tools/git/cmd/git.exe';
    await shell.pickGitExecutable();
    expect(fake.last('settings.pickFile')).toEqual({ kind: 'git-executable' });
    expect(shell.preferences?.gitPath).toBe('C:/tools/git/cmd/git.exe');
  });

  it('タブへの現在情報の表示は設定で切れる（既定はオン）', async () => {
    const { shell, fake } = await boot();
    expect(shell.preferences?.tabShowCurrentInfo).toBe(true);
    await shell.setTabShowCurrentInfo(false);
    expect(fake.last('settings.update')).toEqual({ patch: { tabShowCurrentInfo: false } });
    expect(shell.preferences?.tabShowCurrentInfo).toBe(false);
  });

  it('保存に失敗したら好みを進めず、失敗を見せる', async () => {
    const { shell, fake } = await boot();
    fake.fail('settings.update', { kind: 'internal', message: '設定ファイルを書けません' });
    await shell.setTabShowCurrentInfo(false);
    expect(shell.preferences?.tabShowCurrentInfo).toBe(true);
    expect(shell.error?.message).toBe('設定ファイルを書けません');
  });
});
