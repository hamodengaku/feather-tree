import { describe, expect, it } from 'vitest';
import type { CommandLogEntryDto, FeatherTreeBridge } from '@feathertree/ipc';
import { AppState } from '../src/lib/appState.svelte.js';
import { TabActivity } from '../src/lib/tabActivity.js';
import { FakeBridge, branch, commit, entry, installDocumentStub } from './fakeBridge.js';

installDocumentStub();

/**
 * renderer の状態機械を main 抜きで検証する。
 * Phase 5 の「変更一覧 → ステージ → コミット」の縦の流れと、
 * 設計上の制約（タブ切替で一覧を取り直さない・確認は main が強制する）を確認する。
 */
async function load(bridge: FeatherTreeBridge): Promise<AppState> {
  // bridge を注入するので window.ft も document も不要。
  // 読み込み帯の時間の規則は 0 にする（タイマーを残さず、出入りを同期的に確かめる。規則自体は tabActivity.test.ts）
  const app = new AppState(bridge, { tabActivity: new TabActivity({ delayMs: 0, minMs: 0, graceMs: 0 }) });
  await app.initialize();
  return app;
}

async function boot(setup?: (bridge: FakeBridge) => void): Promise<{ app: AppState; bridge: FakeBridge }> {
  const bridge = new FakeBridge();
  setup?.(bridge);
  const app = await load(bridge.build());
  return { app, bridge };
}

describe('起動', () => {
  it('環境・設定・セッション一覧を取得して表示できる状態になる', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt', { kind: 'untracked', worktree: '?' })];
      b.staged = [entry('c.txt', { staged: 'M' })];
    });

    expect(app.environment?.gitPath).toBe('C:/git/git.exe');
    expect(app.settings?.theme).toBe('classic-dark');
    expect(app.sessions).toHaveLength(2);
    expect(app.activeId).toBe('s1');
    expect(app.staged.total).toBe(1);
    expect(app.changes.total).toBe(2);
    expect(app.all.total).toBe(3);
    // ステージ済み・変更・1 パス 1 行（Stash 保存モード用）の 3 つ。どれも git は動かない
    expect(bridge.countOf('statusGetPage')).toBe(3);
  });

  it('git が無い環境では gitPath が null になる', async () => {
    const bridge = new FakeBridge();
    const app = await load({
      ...bridge.build(),
      appGetEnvironment: () =>
        Promise.resolve({
          ok: true as const,
          value: {
            gitPath: null,
            gitSource: null,
            gitVersion: null,
            sshPath: null,
            warning: 'git が見つかりません',
          },
        }),
    });

    expect(app.environment?.gitPath).toBeNull();
    expect(app.environment?.warning).toContain('git が見つかりません');
  });
});

describe('ペイン幅', () => {
  it('center/diff 比率の変更は paneWidths の他フィールドも含めて送る（浅いマージで消えないように）', async () => {
    const { app, bridge } = await boot();

    await app.setCenterRatio(0.6);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([
      { paneWidths: { left: 260, center: 420, centerRatio: 0.6 } },
    ]);
    expect(app.settings?.paneWidths.centerRatio).toBe(0.6);
  });

  it('範囲外の値はクランプする', async () => {
    const { app } = await boot();

    await app.setCenterRatio(0);
    expect(app.settings?.paneWidths.centerRatio).toBe(0.1);

    await app.setCenterRatio(1);
    expect(app.settings?.paneWidths.centerRatio).toBe(0.9);
  });

  it('ブランチペイン幅の変更は paneWidths の他フィールドも含めて送る（浅いマージで消えないように）', async () => {
    const { app, bridge } = await boot();

    await app.setLeftWidth(300);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([
      { paneWidths: { left: 300, center: 420, centerRatio: null } },
    ]);
    expect(app.settings?.paneWidths.left).toBe(300);
  });

  it('ブランチペイン幅は範囲外の値をクランプする', async () => {
    const { app } = await boot();

    await app.setLeftWidth(1);
    expect(app.settings?.paneWidths.left).toBe(120);

    await app.setLeftWidth(99999);
    expect(app.settings?.paneWidths.left).toBe(1200);
  });

  it('ブランチペインのローカル高さを変更・永続化できる', async () => {
    const { app, bridge } = await boot();

    await app.setBranchLocalHeight(250);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ branchLocalHeight: 250 }]);
    expect(app.settings?.branchLocalHeight).toBe(250);
  });

  it('ブランチペインのローカル高さは範囲外の値をクランプする', async () => {
    const { app } = await boot();

    await app.setBranchLocalHeight(1);
    expect(app.settings?.branchLocalHeight).toBe(80);

    await app.setBranchLocalHeight(99999);
    expect(app.settings?.branchLocalHeight).toBe(4000);
  });

  it('ブランチペインの折り畳み状態を変更・永続化できる', async () => {
    const { app, bridge } = await boot();

    await app.setBranchPaneCollapsed(true);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ branchPaneCollapsed: true }]);
    expect(app.settings?.branchPaneCollapsed).toBe(true);

    await app.setBranchPaneCollapsed(false);
    expect(app.settings?.branchPaneCollapsed).toBe(false);
  });

  it('実行ログパネルの高さを変更・永続化できる', async () => {
    const { app, bridge } = await boot();

    await app.setCommandLogHeight(300);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ commandLogHeight: 300 }]);
    expect(app.settings?.commandLogHeight).toBe(300);
  });

  it('実行ログパネルの高さは範囲外の値をクランプする', async () => {
    const { app } = await boot();

    await app.setCommandLogHeight(1);
    expect(app.settings?.commandLogHeight).toBe(120);

    await app.setCommandLogHeight(99999);
    expect(app.settings?.commandLogHeight).toBe(800);
  });

  describe('実行ログ（タブごとの表示と追記通知）', () => {
    const logEntry = (seq: number, sessionId: string | null, args: string[] = ['status']): CommandLogEntryDto => ({
      seq,
      at: '2026-09-13T12:00:00.000Z',
      cwd: 'D:/repo',
      args,
      exitCode: 0,
      elapsedMs: 1,
      sessionId,
    });

    it('パネルを開くと main の保持分を取り直す（閉じるときは取らない）', async () => {
      const { app, bridge } = await boot((b) => {
        b.commandLogEntries = [logEntry(1, 's1')];
      });

      await app.toggleCommandLog();
      expect(app.showCommandLog).toBe(true);
      expect(bridge.lastArgsOf('commandLogRecent')).toEqual([500]);
      expect(app.commandLog.map((e) => e.seq)).toEqual([1]);

      await app.toggleCommandLog();
      expect(app.showCommandLog).toBe(false);
      expect(bridge.countOf('commandLogRecent')).toBe(1);
    });

    it('追記通知で先頭に増え、同じ seq は二重に入れない', async () => {
      const { app, bridge } = await boot();

      bridge.emitCommandLogged(logEntry(1, 's1'));
      bridge.emitCommandLogged(logEntry(2, 's1', ['diff', 'a.txt']));
      expect(app.commandLog.map((e) => e.seq)).toEqual([2, 1]);

      // 取り直しと行き違って同じ記録が届いても増えない
      await app.reloadCommandLog();
      bridge.commandLoggedListeners.forEach((l) => l(logEntry(2, 's1', ['diff', 'a.txt'])));
      expect(app.commandLog.map((e) => e.seq)).toEqual([2, 1]);
    });

    it('既定はアクティブなタブの実行だけ。「すべて」はタブに属さない実行も含む', async () => {
      const { app, bridge } = await boot();
      bridge.emitCommandLogged(logEntry(1, 's1'));
      bridge.emitCommandLogged(logEntry(2, 's2'));
      bridge.emitCommandLogged(logEntry(3, null, ['clone', 'git@example.com:o/r.git']));

      expect(app.activeId).toBe('s1');
      expect(app.visibleCommandLog.map((e) => e.seq)).toEqual([1]);

      await app.activate('s2');
      expect(app.visibleCommandLog.map((e) => e.seq)).toEqual([2]);

      app.setCommandLogScope('all');
      expect(app.visibleCommandLog.map((e) => e.seq)).toEqual([3, 2, 1]);
    });

    it('タブが 1 つも無いとき、既定では空で、すべてのリポジトリではクローンの記録が見える', async () => {
      const { app, bridge } = await boot((b) => {
        b.sessions = [];
        b.activeId = null;
      });
      bridge.emitCommandLogged(logEntry(1, null, ['clone', 'git@example.com:o/r.git']));

      expect(app.visibleCommandLog).toEqual([]);
      app.setCommandLogScope('all');
      expect(app.visibleCommandLog.map((e) => e.seq)).toEqual([1]);
    });

    /*
     * 表示範囲は実行ログと失敗の**両方**に効く（2026-09-19 改定）。
     * 片方だけに効くと、押しても変わらないタブができて「効いていない」と読まれる。
     */
    it('表示範囲は失敗にも効き、すべてにすると他のタブとクローンの失敗も出る', async () => {
      const { app } = await boot((b) => {
        b.sessions = [
          { id: 's1', root: 'C:/r1', displayName: 'r1' },
          { id: 's2', root: 'C:/r2', displayName: 'r2' },
        ];
        b.activeId = 's1';
      });

      // 既定はアクティブなタブの分だけ（チェックボックスはオフ）
      expect(app.commandLogScope).toBe('tab');

      await app.activate('s2');
      await app.fetch('origin-missing').catch(() => undefined);
      const s2Failures = app.visibleErrorLog.length;

      await app.activate('s1');
      expect(app.visibleErrorLog).toHaveLength(0);

      // 「開いているすべてのリポジトリ」にすると、他のタブの失敗も見える
      app.setCommandLogScope('all');
      expect(app.visibleErrorLog.length).toBeGreaterThanOrEqual(s2Failures);
      expect(app.visibleErrorLog.length).toBe(app.errorLog.length);
    });

    /*
     * クローンのようにセッションが立つ前の失敗は sessionId が null になる。
     * 既定（アクティブなタブの分だけ）では**永久に辿り着けない**ので、パネルは空のときの文言で
     * チェックを入れるよう案内している。その前提がここで崩れていないことを見る。
     */
    it('タブに属さない失敗は「開いているすべてのリポジトリ」にしたときだけ出る', async () => {
      const { app } = await boot((b) => {
        b.sessions = [];
        b.activeId = null;
      });

      // タブが無い状態での失敗（ここでは設定の保存）は、どのタブにも属さない
      await app.setBranchExpanded(['local:feature']);

      expect(app.errorLog.length).toBeGreaterThan(0);
      expect(app.errorLog.every((e) => e.sessionId === null)).toBe(true);

      // タブが無いので既定では 1 件も出ない ＝ チェックを入れないと辿り着けない
      expect(app.visibleErrorLog).toHaveLength(0);
      app.setCommandLogScope('all');
      expect(app.visibleErrorLog.length).toBe(app.errorLog.length);
    });
  });

  it('ステージ済み/変更の分割高さを変更・永続化できる', async () => {
    const { app, bridge } = await boot();

    await app.setStagedHeight(250);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ stagedHeight: 250 }]);
    expect(app.settings?.stagedHeight).toBe(250);
  });

  it('ステージ済み/変更の分割高さは範囲外の値をクランプする', async () => {
    const { app } = await boot();

    await app.setStagedHeight(1);
    expect(app.settings?.stagedHeight).toBe(80);

    await app.setStagedHeight(99999);
    expect(app.settings?.stagedHeight).toBe(4000);
  });
});

/*
 * 失敗の自動表示（2026-09-23 追加）。
 *
 * 押したのに何も起きない（ように見える）のがいちばん困るので、**操作起点の失敗
 * （#setError）のときだけ**パネルを開いてエラータブに合わせる。
 * 始めた覚えの無い失敗（#logError）では開かない——「何もしていないのに壊れた」と読まれるため。
 */
describe('失敗したときの実行ログパネルの自動表示', () => {
  /** 非 git フォルダを選んだときの main の応答（#1 の rev-parse が落ちる）。 */
  const notARepository = {
    ok: false as const,
    error: {
      kind: 'not-a-repository' as const,
      message: 'git リポジトリではありません。',
      detail: 'fatal: not a git repository',
    },
  };

  it('タブが無いときに非 git フォルダを選ぶと、パネルが開きエラータブに中身がある', async () => {
    const bridge = new FakeBridge();
    bridge.sessions = [];
    bridge.activeId = null;
    const app = await load({
      ...bridge.build(),
      sessionPickAndCreate: () => Promise.resolve(notARepository),
    });

    expect(app.showCommandLog).toBe(false);

    await app.openRepository();

    expect(app.showCommandLog).toBe(true);
    expect(app.commandLogView).toBe('errors');
    /*
     * タブが無い＝失敗の sessionId が null なので、既定の絞り込み（アクティブなタブの分だけ）
     * のままでは落ちてしまう。**開いた先が空では自動表示の意味が無い**ので範囲を広げる。
     */
    expect(app.commandLogScope).toBe('all');
    expect(app.visibleErrorLog.map((e) => e.message)).toEqual(['git リポジトリではありません。']);
  });

  it('アクティブなタブの失敗なら、表示範囲は広げない（利用者の絞り込みを壊さない）', async () => {
    const bridge = new FakeBridge();
    const app = await load({
      ...bridge.build(),
      settingsUpdate: () =>
        Promise.resolve({ ok: false, error: { kind: 'internal', message: '設定ファイルを書けません' } }),
    });
    expect(app.activeId).toBe('s1');

    await app.setBranchExpanded(['local:obana']);

    expect(app.showCommandLog).toBe(true);
    expect(app.commandLogView).toBe('errors');
    // 既定の絞り込みのままで見えるので、広げる必要が無い
    expect(app.commandLogScope).toBe('tab');
    expect(app.visibleErrorLog.map((e) => e.message)).toEqual(['設定ファイルを書けません']);
  });

  it('パネルを開いてコマンドを見ている最中に失敗すると、エラータブへ切り替わる', async () => {
    const bridge = new FakeBridge();
    const app = await load({
      ...bridge.build(),
      settingsUpdate: () =>
        Promise.resolve({ ok: false, error: { kind: 'internal', message: '設定ファイルを書けません' } }),
    });

    await app.toggleCommandLog();
    expect(app.commandLogView).toBe('log');

    await app.setBranchExpanded(['local:obana']);

    expect(app.showCommandLog).toBe(true);
    expect(app.commandLogView).toBe('errors');
  });

  /*
   * 始めた覚えの無い失敗では開かない。ここで使う setBranchExpanded は
   * **タブが無いとき**だけ #logError を通る（リポジトリが決まらないので保存できない）。
   */
  it('操作起点でない失敗（#logError）ではパネルを開かない', async () => {
    const { app } = await boot((b) => {
      b.sessions = [];
      b.activeId = null;
    });

    await app.setBranchExpanded(['local:feature']);

    expect(app.errorLog.length).toBeGreaterThan(0);
    expect(app.showCommandLog).toBe(false);
    expect(app.commandLogView).toBe('log');
    expect(app.commandLogScope).toBe('tab');
  });
});

describe('タブの並び替え', () => {
  it('ドラッグ中はローカルの表示順だけを更新し、IPC は呼ばない', async () => {
    const { app, bridge } = await boot();
    const before = bridge.calls.length;

    app.reorderTabs(['s2', 's1']);

    expect(app.sessions.map((s) => s.id)).toEqual(['s2', 's1']);
    expect(bridge.calls.length).toBe(before);
  });

  it('確定時に新しい順序を IPC で送る', async () => {
    const { app, bridge } = await boot();

    app.reorderTabs(['s2', 's1']);
    await app.commitTabOrder();

    expect(bridge.lastArgsOf('sessionReorder')).toEqual([['s2', 's1']]);
  });
});

describe('タブ切替', () => {
  it('一覧を取り直さない（キャッシュから復元する）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });

    const pagesAfterBoot = bridge.countOf('statusGetPage');

    await app.activate('s2');
    const pagesAfterFirstSwitch = bridge.countOf('statusGetPage');
    await app.activate('s1');

    // s2 は初回なので取得が走るが、s1 への復帰は取得ゼロ
    expect(pagesAfterFirstSwitch).toBeGreaterThan(pagesAfterBoot);
    expect(bridge.countOf('statusGetPage')).toBe(pagesAfterFirstSwitch);
    expect(app.activeId).toBe('s1');
  });

  it('同じタブを選び直しても IPC を呼ばない', async () => {
    const { app, bridge } = await boot();
    const before = bridge.calls.length;
    await app.activate('s1');
    expect(bridge.calls.length).toBe(before);
  });
});

describe('ステージングとコミット', () => {
  it('すべてステージは範囲指定 1 回で送る（パス配列を送らない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = Array.from({ length: 500 }, (_, i) => entry(`f${String(i)}.txt`));
    });

    await app.stage({ kind: 'filtered', filter: { group: 'changes' } });

    expect(bridge.countOf('stage')).toBe(1);
    const args = bridge.lastArgsOf('stage');
    expect(args?.[1]).toEqual({ kind: 'filtered', filter: { group: 'changes' } });
    // パス配列が IPC に乗っていないこと
    expect(JSON.stringify(args)).not.toContain('f499.txt');
  });

  it('コミットできる条件を正しく判定する', async () => {
    const { app } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });

    expect(app.canCommit).toBe(false);
    app.commitMessage = '   ';
    expect(app.canCommit).toBe(false);
    app.commitMessage = 'メッセージ';
    expect(app.canCommit).toBe(true);
  });

  it('ステージ済みが無ければコミットできない（amend を除く）', async () => {
    const { app } = await boot();
    app.commitMessage = 'メッセージ';
    expect(app.canCommit).toBe(false);
    app.amend = true;
    expect(app.canCommit).toBe(true);
  });

  it('コミット成功でメッセージがクリアされ一覧が更新される', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    app.commitMessage = 'コミットする';
    const pagesBefore = bridge.countOf('statusGetPage');

    await app.commit();

    expect(bridge.countOf('commit')).toBe(1);
    expect(app.commitMessage).toBe('');
    expect(app.amend).toBe(false);
    expect(bridge.countOf('statusGetPage')).toBeGreaterThan(pagesBefore);
  });

  /*
   * 件名の出所は #3（for-each-ref）しかなく、#2 は件名を持たない。
   * 取り直さないとリポジトリタブに 1 つ前の件名が残る
   * （対応表の例外「コミット後の反映: #10 → #2 → #3」）。
   */
  it('コミット成功後はブランチ一覧も取り直す（件名を新鮮に保つため）', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    app.commitMessage = 'コミットする';
    const before = bridge.countOf('branchList');

    await app.commit();

    expect(bridge.countOf('branchList')).toBe(before + 1);
  });

  it('amend のチェックを入れると、空の欄に HEAD のメッセージを流し込む（#50）', async () => {
    const { app, bridge } = await boot();

    await app.setAmend(true);

    expect(bridge.countOf('logHeadMessage')).toBe(1);
    expect(app.commitMessage).toBe(bridge.headMessage);

    // 手を付けずに外すと空に戻る
    await app.setAmend(false);
    expect(app.commitMessage).toBe('');
  });

  it('amend のチェックは書きかけのメッセージを上書きせず、編集後に外しても消さない', async () => {
    const { app, bridge } = await boot();
    app.commitMessage = '書きかけ';

    await app.setAmend(true);
    expect(bridge.countOf('logHeadMessage')).toBe(0);
    expect(app.commitMessage).toBe('書きかけ');

    app.commitMessage = '';
    await app.setAmend(false);
    await app.setAmend(true);
    app.commitMessage += ' 追記';
    await app.setAmend(false);
    expect(app.commitMessage).toBe(`${bridge.headMessage ?? ''} 追記`);
  });

  it('コミットが無いリポジトリでは amend できない', async () => {
    const { app } = await boot((b) => {
      b.head = { oid: null, branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };
    });
    expect(app.canAmend).toBe(false);
  });

  it('コミット&プッシュ: 確認を挟み、承認でコミット → 上流へプッシュ', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
      b.branches = [branch('main', { upstream: 'origin/main' })];
    });
    app.commitMessage = 'まとめて';
    app.pushWithCommit = true;
    expect(app.commitPushes).toBe(true);

    await app.submitCommit();
    expect(app.commitPushConfirmOpen).toBe(true);
    expect(bridge.countOf('commit')).toBe(0);

    await app.acceptCommitAndPush(false);

    expect(bridge.countOf('commit')).toBe(1);
    expect(bridge.lastArgsOf('remotePush')).toEqual([
      's1',
      { remote: 'origin', branch: 'main', setUpstream: false },
    ]);
    expect(app.settings?.confirmCommitAndPush).toBe(true);
  });

  it('「同時にプッシュ」が外れていればコミットボタンはコミットだけ（既定はオフ）', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    expect(app.pushWithCommit).toBe(false);
    app.commitMessage = 'コミットだけ';

    await app.submitCommit();

    expect(bridge.countOf('commit')).toBe(1);
    expect(bridge.countOf('remotePush')).toBe(0);
    expect(app.commitPushConfirmOpen).toBe(false);
  });

  it('「同時にプッシュ」は amend 中は効かない（チェックが残っていてもコミットだけ）', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    app.commitMessage = 'やり直し';
    app.pushWithCommit = true;
    app.amend = true;

    expect(app.canPushWithCommit).toBe(false);
    expect(app.commitPushes).toBe(false);
    await app.submitCommit();
    await app.acceptConfirmation();

    expect(bridge.countOf('remotePush')).toBe(0);
  });

  it('コミット&プッシュ: 「再表示しない」で設定を切り、以後は確認なしで実行する', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    app.commitMessage = '1 回目';
    await app.requestCommitAndPush();
    await app.acceptCommitAndPush(true);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ confirmCommitAndPush: false }]);
    // 上流が無いので origin へ上流を張る（#25）
    expect(bridge.lastArgsOf('remotePush')).toEqual([
      's1',
      { remote: 'origin', branch: 'main', setUpstream: true },
    ]);

    bridge.staged = [entry('b.txt', { staged: 'M' })];
    await app.reloadActive();
    app.commitMessage = '2 回目';
    await app.requestCommitAndPush();
    expect(app.commitPushConfirmOpen).toBe(false);
    expect(bridge.countOf('commit')).toBe(2);
  });

  it('コミット&プッシュ: コミットが失敗したらプッシュしない', async () => {
    const bridge = new FakeBridge();
    bridge.staged = [entry('a.txt', { staged: 'M' })];
    bridge.settings = { ...bridge.settings, confirmCommitAndPush: false };
    const app = await load({
      ...bridge.build(),
      commit: () => Promise.resolve({ ok: false as const, error: { kind: 'internal', message: 'hook failed' } }),
    });
    app.commitMessage = '失敗する';

    await app.requestCommitAndPush();

    expect(bridge.countOf('remotePush')).toBe(0);
    expect(app.error?.message).toBe('hook failed');
  });

  it('コミット&プッシュは amend 中・detached では押せない', async () => {
    const { app } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    app.commitMessage = 'x';
    expect(app.canCommitAndPush).toBe(true);
    app.amend = true;
    expect(app.canCommitAndPush).toBe(false);

    const { app: detached } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
      b.head = { oid: 'abc', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });
    detached.commitMessage = 'x';
    expect(detached.canCommitAndPush).toBe(false);
  });

  it('確認待ちで止まったコミットではブランチ一覧を取り直さない', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
      b.requireConfirmation = 'commit';
    });
    app.commitMessage = 'やり直す';
    app.amend = true;
    const before = bridge.countOf('branchList');

    await app.commit();
    expect(app.pendingConfirmation).not.toBeNull();
    expect(bridge.countOf('branchList')).toBe(before);

    // 承認して実際にコミットされたら取り直す
    await app.acceptConfirmation();
    expect(bridge.countOf('branchList')).toBe(before + 1);
  });

  it('ファイルを選ぶと diff を取得する', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });

    await app.select({ path: 'a.txt', side: 'unstaged' });

    expect(app.selected?.path).toBe('a.txt');
    expect(bridge.lastArgsOf('diffGet')).toEqual(['s1', 'a.txt', 'unstaged']);
  });

  /*
   * 未マージのファイルだけは行き先が違う。`git diff` は結合 diff しか出さず、
   * 利用者が読みたいマーカーの中身が出ないため（contract の conflictGet の注記）。
   */
  it('未マージのファイルを選ぶと diff ではなくコンフリクトを取得する', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('c.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
    });

    await app.select({ path: 'c.txt', side: 'unstaged' });

    expect(app.selectedUnmerged).toBe(true);
    expect(bridge.lastArgsOf('conflictGet')).toEqual(['s1', 'c.txt']);
    expect(bridge.countOf('diffGet')).toBe(0);
    expect(app.diff).toBeNull();
    expect(app.conflict?.sections).toHaveLength(1);
  });

  it('コンフリクトの採用では、表示していた座標と行数を指紋として送る', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('c.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
    });

    await app.select({ path: 'c.txt', side: 'unstaged' });
    const section = app.conflict?.sections[0];
    if (section === undefined) throw new Error('衝突が取れていない');

    await app.resolveConflict(section, 'ours-theirs');

    expect(bridge.lastArgsOf('conflictResolve')).toEqual([
      's1',
      {
        path: 'c.txt',
        section: { index: 0, startLine: 1, endLine: 5, ourCount: 1, theirCount: 1 },
        choice: 'ours-theirs',
      },
    ]);
    // 採用の後は取り直して、マーカーが減った表示になる
    expect(app.conflict?.sections).toHaveLength(0);
  });

  it('すでに出しているファイルを選び直しても取り直さない（スクロール位置を飛ばさない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });
    const before = bridge.countOf('diffGet');

    await app.select({ path: 'a.txt', side: 'unstaged' });

    expect(bridge.countOf('diffGet')).toBe(before);
  });

  it('同じパスでもステージの側が違えば取り直す（中身が別物）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });
    const before = bridge.countOf('diffGet');

    await app.select({ path: 'a.txt', side: 'staged' });

    expect(bridge.countOf('diffGet')).toBe(before + 1);
    expect(bridge.lastArgsOf('diffGet')).toEqual(['s1', 'a.txt', 'staged']);
  });

  /*
   * ちらつき対策（既出なら取り直さない）は、コンフリクト表示にも同じく効く必要がある。
   * 未マージのファイルは diff ではなく conflict に入るので、判定がそれを見ていないと
   * **コンフリクト中のファイルだけ**取り直しが走る。両方の改修が噛み合っているかの検査。
   */
  it('未マージのファイルを選び直しても取り直さない（conflict も「出している」に数える）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('c.txt', { kind: 'unmerged', staged: 'U', worktree: 'U' })];
    });
    await app.select({ path: 'c.txt', side: 'unstaged' });
    const before = bridge.countOf('conflictGet');

    await app.select({ path: 'c.txt', side: 'unstaged' });

    expect(bridge.countOf('conflictGet')).toBe(before);
  });

  it('取得に失敗したファイルは選び直すと再度取りにいく（押し直しで再試行できる）', async () => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt')];
    let attempts = 0;
    const app = await load({
      ...bridge.build(),
      diffGet: () => {
        attempts += 1;
        return Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: '読めません' },
        });
      },
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });
    expect(attempts).toBe(1);

    await app.select({ path: 'a.txt', side: 'unstaged' });

    expect(attempts).toBe(2);
  });
});

describe('更新（リロード）の対象', () => {
  it('更新ボタンは表示物をすべて取り直す（非アクティブ中の外部操作を拾うため）', async () => {
    const { app, bridge } = await boot((b) => {
      b.branches = [branch('main', { isHead: true })];
    });
    expect(app.branches.map((b) => b.shortName)).toEqual(['main']);

    // 非アクティブの間に、ターミナル等でブランチが増えた状況
    bridge.branches = [branch('main', { isHead: true }), branch('obana/topic')];
    const summariesBefore = bridge.countOf('statusGetSummary');
    const branchesBefore = bridge.countOf('branchList');

    await app.refresh('full');

    expect(bridge.lastArgsOf('sessionRefresh')).toEqual(['s1', 'full']);
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(summariesBefore);
    expect(bridge.countOf('branchList')).toBeGreaterThan(branchesBefore);
    expect(app.branches.map((b) => b.shortName)).toEqual(['main', 'obana/topic']);
  });

  it('更新してもユーザーの入力は消さない', async () => {
    const { app } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    app.commitMessage = '書きかけのメッセージ';
    app.amend = true;
    app.createBranchOpen = true;

    await app.refresh('full');

    expect(app.commitMessage).toBe('書きかけのメッセージ');
    expect(app.amend).toBe(true);
    expect(app.createBranchOpen).toBe(true);
  });

  it('書き込み操作の後はブランチ一覧を取り直さない（main が取り直していないため）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });
    const before = bridge.countOf('branchList');

    await app.stage({ kind: 'paths', paths: ['a.txt'] });

    expect(bridge.countOf('branchList')).toBe(before);
  });

  it('タブを戻したときはキャッシュから復元し、取りに行かない', async () => {
    const { app, bridge } = await boot((b) => {
      b.branches = [branch('main', { isHead: true })];
    });

    await app.activate('s2');
    const afterFirstSwitch = bridge.countOf('branchList');
    await app.activate('s1');

    expect(bridge.countOf('branchList')).toBe(afterFirstSwitch);
    expect(app.branches.map((b) => b.shortName)).toEqual(['main']);
  });
});

describe('ブランチ操作', () => {
  it('ブランチ切替は確認なしで即実行し、一覧を更新する', async () => {
    const { app, bridge } = await boot((b) => {
      b.branches = [branch('main', { isHead: true }), branch('feature')];
    });
    const pagesBefore = bridge.countOf('statusGetSummary');
    const branchesBefore = bridge.countOf('branchList');

    await app.switchBranch('feature');

    expect(bridge.lastArgsOf('branchSwitch')).toEqual(['s1', 'feature']);
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(pagesBefore);
    // ローカル同士の切替では顔ぶれが変わらないのでブランチ一覧は読み直さない
    expect(bridge.countOf('branchList')).toBe(branchesBefore);
    expect(app.error).toBeNull();
  });

  it('リモートブランチへの切替はブランチ一覧も読み直す（新しいローカル枝が増えるため）', async () => {
    const { app, bridge } = await boot((b) => {
      b.branches = [branch('main', { isHead: true })];
    });
    const branchesBefore = bridge.countOf('branchList');
    // main が #47 を打って一覧を取り直した状態（新しいローカル枝が載っている）
    bridge.branches = [
      branch('main'),
      branch('feature/x', { isHead: true, upstream: 'origin/feature/x' }),
    ];

    await app.switchBranch('origin/feature/x');

    expect(bridge.lastArgsOf('branchSwitch')).toEqual(['s1', 'origin/feature/x']);
    expect(bridge.countOf('branchList')).toBeGreaterThan(branchesBefore);
    expect(app.branches.map((b) => b.shortName)).toContain('feature/x');
  });

  it('ブランチ作成に成功するとダイアログを閉じ、一覧に作った枝が出る', async () => {
    const { app, bridge } = await boot((b) => {
      b.branches = [branch('main', { isHead: true })];
    });
    const branchesBefore = bridge.countOf('branchList');
    // main は #14 のあとに #3 を済ませている状態
    bridge.branches = [branch('main'), branch('obana/topic', { isHead: true })];

    app.openCreateBranch();
    await app.createBranch('obana/topic', 'main', () => app.closeCreateBranch());

    expect(bridge.lastArgsOf('branchCreate')).toEqual(['s1', { name: 'obana/topic', startPoint: 'main' }]);
    expect(app.createBranchOpen).toBe(false);
    expect(bridge.countOf('branchList')).toBeGreaterThan(branchesBefore);
    expect(app.branches.map((b) => b.shortName)).toContain('obana/topic');
  });

  /*
   * 作ったブランチは対応表 #3 の結果にしか現れない。取り直さないと、
   * ブランチペインに新しいブランチが出ないまま、現在ブランチの印だけがどこにも付かなくなる。
   * main 側（operations.createBranch の refreshBranches）と両方揃って初めて直る。
   */
  it('ブランチ作成の成功後はブランチ一覧も取り直す（作ったブランチは #3 にしか出ない）', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('branchList');

    await app.createBranch('obana/topic', 'main');

    expect(bridge.countOf('branchList')).toBe(before + 1);
  });

  it('ブランチ作成が失敗したらダイアログを閉じずエラーを保持する', async () => {
    const bridge = new FakeBridge();
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      branchCreate: () =>
        Promise.resolve({ ok: false, error: { kind: 'git-failed', message: '同名のブランチが既に存在します' } }),
    };
    const app = await load(failing);
    app.openCreateBranch();

    await app.createBranch('main', 'main', () => app.closeCreateBranch());

    expect(app.createBranchOpen).toBe(true);
    expect(app.error?.message).toBe('同名のブランチが既に存在します');
  });

  it('今いるブランチを作成ダイアログの既定値の元にする', async () => {
    const { app } = await boot();
    expect(app.currentBranch).toBe('main');
  });

  it('detached HEAD では起点が定まらないので作成ダイアログを開かない', async () => {
    const { app } = await boot((b) => {
      b.head = { oid: 'abc', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });

    app.openCreateBranch();

    expect(app.currentBranch).toBeNull();
    expect(app.createBranchOpen).toBe(false);
  });
});

describe('ステージ切替と、そのあとの選択位置', () => {
  it('ダブルクリックでステージへ移す', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });

    await app.toggleStage({ path: 'a.txt', side: 'unstaged' });

    expect(bridge.countOf('stage')).toBe(1);
    expect(bridge.lastArgsOf('stage')?.[1]).toEqual({ kind: 'paths', paths: ['a.txt'] });
    expect(app.staged.entries.some((e) => e?.path === 'a.txt')).toBe(true);
  });

  it('ダブルクリックでステージ済みから戻す', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });

    await app.toggleStage({ path: 'a.txt', side: 'staged' });

    expect(bridge.countOf('unstage')).toBe(1);
    expect(app.changes.entries.some((e) => e?.path === 'a.txt')).toBe(true);
  });

  it('ステージすると選択が 1 行下へ移る', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt'), entry('c.txt')];
    });
    await app.select({ path: 'b.txt', side: 'unstaged' });

    await app.toggleStage({ path: 'b.txt', side: 'unstaged' });

    expect(app.selected).toEqual({ path: 'c.txt', side: 'unstaged' });
  });

  it('選択が移るのはステージが済んだあと（git を投げる時点ではまだ元の行）', async () => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt'), entry('b.txt')];
    const base = bridge.build();
    let selectedWhenStaging: unknown = null;
    const app = await load({
      ...base,
      stage: (id, target) => {
        selectedWhenStaging = app.selected;
        return base.stage(id, target);
      },
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    await app.toggleStage({ path: 'a.txt', side: 'unstaged' });

    expect(selectedWhenStaging).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(app.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
  });

  it('一番下をステージすると 1 行上へ移る', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt'), entry('c.txt')];
    });
    await app.select({ path: 'c.txt', side: 'unstaged' });

    await app.toggleStage({ path: 'c.txt', side: 'unstaged' });

    expect(app.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
  });

  it('最後の 1 件をステージすると選択が外れる', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    await app.toggleStage({ path: 'a.txt', side: 'unstaged' });

    expect(app.selected).toBeNull();
    expect(app.diff).toBeNull();
  });

  it('複数選択でステージすると、一番下の次へ移る', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt'), entry('c.txt'), entry('d.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    await app.stage({ kind: 'paths', paths: ['a.txt', 'b.txt', 'c.txt'] });

    expect(app.selected).toEqual({ path: 'd.txt', side: 'unstaged' });
  });

  it('すべてステージでは選択を解除する', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    await app.stage({ kind: 'filtered', filter: { group: 'changes' } });

    expect(app.selected).toBeNull();
  });

  it('反対側のリストを選んでいるときは動かさない', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt')];
      b.staged = [entry('z.txt', { staged: 'M' })];
    });
    await app.select({ path: 'z.txt', side: 'staged' });

    await app.stage({ kind: 'paths', paths: ['a.txt'] });

    expect(app.selected).toEqual({ path: 'z.txt', side: 'staged' });
  });

  it('失敗したときは選択を動かさない（ステージできていないので、そのファイルに留まる）', async () => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt'), entry('b.txt')];
    const app = await load({
      ...bridge.build(),
      stage: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: '失敗しました' },
        }),
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    await app.toggleStage({ path: 'a.txt', side: 'unstaged' });

    expect(app.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(app.error?.message).toBe('失敗しました');
  });
});

describe('破壊的操作の確認 (決定 16)', () => {
  it('main が拒否したら確認ダイアログの内容を保持する', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'discard';
      b.changes = [entry('a.txt')];
    });

    await app.discard({ kind: 'paths', paths: ['a.txt'] });

    expect(app.pendingConfirmation).not.toBeNull();
    expect(app.pendingConfirmation?.confirmation.confirmLabel).toBe('実行');
    expect(app.error).toBeNull();
    expect(bridge.confirmedCalls).toEqual([]);
  });

  it('承認すると confirmed: true で再送する', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'discard';
      b.changes = [entry('a.txt')];
    });

    await app.discard({ kind: 'paths', paths: ['a.txt'] });
    await app.acceptConfirmation();

    expect(bridge.confirmedCalls).toEqual(['discard']);
    expect(app.pendingConfirmation).toBeNull();
  });

  it('キャンセルすると再送しない', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'deleteUntracked';
      b.changes = [entry('a.txt', { kind: 'untracked', worktree: '?' })];
    });

    await app.deleteUntracked({ kind: 'filtered', filter: { group: 'untracked' } });
    app.cancelConfirmation();

    expect(app.pendingConfirmation).toBeNull();
    expect(bridge.confirmedCalls).toEqual([]);
    expect(bridge.countOf('deleteUntracked')).toBe(1);
  });

  it('確認不要な操作では確認を出さない', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });
    await app.stage({ kind: 'all' });
    expect(app.pendingConfirmation).toBeNull();
    expect(app.error).toBeNull();
  });
});

/*
 * 脆弱性診断 §5: ファイルを開く（shellOpenPath）は git 操作ではないため他の破壊的操作とは
 * 別枠だが、main が同じ 'needs-confirmation' の形で拒否してくるので、renderer 側の受け方は
 * discard 等と同じ確認フローを通る（decisions 決定 16 の例外）。
 */
describe('実行可能ファイルを開く確認（脆弱性診断 §5）', () => {
  it('main が拒否したら確認ダイアログの内容を保持する（無確認では openPath へ進まない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'shellOpenPath';
    });

    await app.openFile('malware.exe');

    expect(app.pendingConfirmation?.confirmation.action).toBe('open-executable-file');
    expect(app.error).toBeNull();
    expect(bridge.confirmedCalls).toEqual([]);
  });

  it('承認すると confirmed: true で再送する', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'shellOpenPath';
    });

    await app.openFile('malware.exe');
    await app.acceptConfirmation();

    expect(bridge.confirmedCalls).toEqual(['shellOpenPath']);
    expect(app.pendingConfirmation).toBeNull();
  });

  it('キャンセルすると confirmed 付きで再送しない', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'shellOpenPath';
    });

    await app.openFile('malware.exe');
    app.cancelConfirmation();

    expect(app.pendingConfirmation).toBeNull();
    expect(bridge.confirmedCalls).toEqual([]);
    expect(bridge.countOf('shellOpenPath')).toBe(1);
  });

  it('「フォルダで表示」の代替行動を持つ（実行せずに確認できる）', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'shellOpenPath';
    });

    await app.openFile('malware.exe');
    app.pendingConfirmation?.secondary?.onClick();
    await Promise.resolve();

    expect(bridge.lastArgsOf('shellShowInFolder')).toEqual(['s1', 'malware.exe']);
  });

  it('確認不要なファイル（README.md 相当）は確認を出さずに開く', async () => {
    const { app, bridge } = await boot();

    await app.openFile('README.md');

    expect(app.pendingConfirmation).toBeNull();
    expect(bridge.lastArgsOf('shellOpenPath')).toEqual(['s1', 'README.md', undefined]);
  });
});

describe('エラー表示', () => {
  it('git の失敗は原文つきで保持する', async () => {
    const bridge = new FakeBridge();
    const app = await load({
      ...bridge.build(),
      stage: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: '失敗しました', detail: 'fatal: something' },
        }),
    });

    await app.stage({ kind: 'all' });

    expect(app.error?.message).toBe('失敗しました');
    expect(app.error?.detail).toBe('fatal: something');
    app.dismissError();
    expect(app.error).toBeNull();
  });
});

describe('main からの通知', () => {
  it('ウィンドウ復帰時の更新通知で一覧を取り直す', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('statusGetSummary');

    bridge.emitChanged(app.activeId ?? '');
    await new Promise((r) => setTimeout(r, 30));

    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(before);
  });

  it('別タブの通知は無視する', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('statusGetSummary');

    bridge.emitChanged('s2');
    await new Promise((r) => setTimeout(r, 30));

    expect(bridge.countOf('statusGetSummary')).toBe(before);
    expect(app.activeId).toBe('s1');
  });
});

describe('設定ダイアログの Git / ssh 通信タブ', () => {
  it('git.exe のパスを保存したら、検出結果を取り直す（表示が古いまま残らない）', async () => {
    const { app, bridge } = await boot();
    const mark = bridge.calls.length;

    await app.setGitPath('C:/tools/git/cmd/git.exe');

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ gitPath: 'C:/tools/git/cmd/git.exe' }]);
    expect(app.settings?.gitPath).toBe('C:/tools/git/cmd/git.exe');
    // main は gitPath の変更で git を解決し直すので、環境も取り直していないと表示がずれる
    expect(bridge.calls.slice(mark).map((c) => c.name)).toContain('appGetEnvironment');
  });

  it('自動探索に戻すときは null を送る', async () => {
    const { app, bridge } = await boot();

    await app.setGitPath(null);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ gitPath: null }]);
  });

  it('git.exe を選ぶとそのまま保存する。キャンセルなら何も送らない', async () => {
    const { app, bridge } = await boot();

    bridge.pickFileResult = null;
    const mark = bridge.calls.length;
    await app.pickGitExecutable();
    expect(bridge.calls.slice(mark).map((c) => c.name)).toEqual(['dialogPickFile']);

    bridge.pickFileResult = 'C:/tools/git/cmd/git.exe';
    await app.pickGitExecutable();
    expect(bridge.lastArgsOf('dialogPickFile')).toEqual(['git-executable']);
    expect(app.settings?.gitPath).toBe('C:/tools/git/cmd/git.exe');
  });

  it('SSH 秘密鍵はアクティブなタブのリポジトリに保存する。git は動かさない', async () => {
    const { app, bridge } = await boot();
    const mark = bridge.calls.length;

    bridge.pickFileResult = 'C:/Users/me/.ssh/id_ed25519';
    await app.pickSshKey();

    expect(bridge.lastArgsOf('dialogPickFile')).toEqual(['ssh-private-key']);
    // リポジトリは**セッション id で**指す（renderer からパスを渡さない）
    expect(bridge.lastArgsOf('sshSetKey')).toEqual(['s1', 'C:/Users/me/.ssh/id_ed25519']);
    expect(app.sshKeyPath).toBe('C:/Users/me/.ssh/id_ed25519');
    // 鍵の設定は次の git から効く。設定した時点では git を 1 本も起動しない
    expect(bridge.calls.slice(mark).map((c) => c.name)).toEqual(['dialogPickFile', 'sshSetKey']);
  });

  it('鍵はリポジトリごとに独立して見える（タブを切り替えると相手の鍵は出ない）', async () => {
    const { app, bridge } = await boot();

    bridge.pickFileResult = 'C:/keys/one';
    await app.pickSshKey();
    expect(app.sshKeyPath).toBe('C:/keys/one');

    await app.activate('s2');
    expect(app.sshKeyPath).toBeNull();

    bridge.pickFileResult = 'C:/keys/two';
    await app.pickSshKey();
    expect(app.sshKeyPath).toBe('C:/keys/two');

    await app.activate('s1');
    expect(app.sshKeyPath).toBe('C:/keys/one');
  });

  it('選ぶだけ（クローンの入力欄用）は保存しない', async () => {
    const { app, bridge } = await boot();
    const mark = bridge.calls.length;

    bridge.pickFileResult = 'C:/keys/for-clone';
    expect(await app.pickSshKeyPath()).toBe('C:/keys/for-clone');

    expect(bridge.calls.slice(mark).map((c) => c.name)).toEqual(['dialogPickFile']);
    expect(app.sshKeyPath).toBeNull();
  });

  it('SSH 鍵を「使わない」に戻すときは null を送る', async () => {
    const { app, bridge } = await boot();

    await app.setSshKeyPath(null);

    expect(bridge.lastArgsOf('sshSetKey')).toEqual(['s1', null]);
  });

  it('コミット情報はアクティブなタブのものを読む', async () => {
    const { app, bridge } = await boot();

    await app.loadGitIdentity();

    expect(bridge.lastArgsOf('gitConfigGetIdentity')).toEqual(['s1']);
    expect(app.gitIdentity?.name.value).toBe('Local Name');
  });

  it('タブが無ければコミット情報を読まない（git を動かさない）', async () => {
    const { app, bridge } = await boot();
    app.activeId = null;
    const mark = bridge.calls.length;

    await app.loadGitIdentity();

    expect(bridge.calls.slice(mark)).toEqual([]);
    expect(app.gitIdentity).toBeNull();
  });

  it('変えたキーだけを送る（両方同じなら git を動かさない）', async () => {
    const { app, bridge } = await boot();
    await app.loadGitIdentity();
    const mark = bridge.calls.length;

    // 同じ値なら IPC を呼ばない
    expect(await app.saveGitIdentity('Local Name', 'local@example.invalid')).toBe(true);
    expect(bridge.calls.slice(mark)).toEqual([]);

    // 名前だけ変えたら email は null（変更しない）
    await app.saveGitIdentity('別の名前', 'local@example.invalid');
    expect(bridge.lastArgsOf('gitConfigSetIdentity')).toEqual([
      's1',
      { name: '別の名前', email: null },
    ]);
  });

  it('継承していた項目は、同じ文字でも変更として送る（ローカルに固定するため）', async () => {
    const { app, bridge } = await boot();
    bridge.gitIdentity = {
      name: { value: 'Global Name', scope: 'inherited' },
      email: { value: 'global@example.invalid', scope: 'inherited' },
    };
    await app.loadGitIdentity();

    await app.saveGitIdentity('Global Name', 'global@example.invalid');

    expect(bridge.lastArgsOf('gitConfigSetIdentity')).toEqual([
      's1',
      { name: 'Global Name', email: 'global@example.invalid' },
    ]);
    // 保存後は読み直さず、手元の状態をローカルとして進める
    expect(app.gitIdentity?.name).toEqual({ value: 'Global Name', scope: 'local' });
    expect(bridge.calls.filter((c) => c.name === 'gitConfigGetIdentity').length).toBe(1);
  });

  it('保存に失敗したら状態を進めずエラーを出す', async () => {
    const { app, bridge } = await boot();
    await app.loadGitIdentity();
    bridge.gitIdentityError = { kind: 'internal', message: '名前を「-」で始めることはできません。' };

    expect(await app.saveGitIdentity('-weird', 'local@example.invalid')).toBe(false);

    expect(app.error?.message).toContain('-');
    expect(app.gitIdentity?.name.value).toBe('Local Name');
  });
});

describe('ウィンドウ復帰時の更新モード', () => {
  it('モードの変更を送信して設定に反映する', async () => {
    const { app, bridge } = await boot();

    await app.setRefocusUpdateMode('modal');

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ refocusUpdateMode: 'modal' }]);
    expect(app.settings?.refocusUpdateMode).toBe('modal');
  });

  it('modal モードの通知を受けて確認待ちになり、承諾すると手動更新経路を呼ぶ', async () => {
    const { app, bridge } = await boot();

    bridge.emitFocusPrompt(app.activeId ?? '');
    expect(app.focusRefreshPrompt).toEqual({ sessionId: 's1' });

    await app.acceptFocusRefreshPrompt();

    expect(app.focusRefreshPrompt).toBeNull();
    expect(bridge.countOf('sessionRefresh')).toBe(1);
  });

  it('しないを選ぶと手動更新を呼ばない', async () => {
    const { app, bridge } = await boot();

    bridge.emitFocusPrompt(app.activeId ?? '');
    app.dismissFocusRefreshPrompt();

    expect(app.focusRefreshPrompt).toBeNull();
    expect(bridge.countOf('sessionRefresh')).toBe(0);
  });

  it('別タブ宛の通知は無視する', async () => {
    const { app, bridge } = await boot();

    bridge.emitFocusPrompt('s2');

    expect(app.focusRefreshPrompt).toBeNull();
  });
});

describe('diff の取得競合', () => {
  it('遅れて届いた古い応答は、新しい選択の差分を上書きしない', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt')];
      b.diffDelayMs = 20;
    });

    // a → b と続けて選ぶ。a の応答のほうが後に届く状況を作る
    const first = app.select({ path: 'a.txt', side: 'unstaged' });
    bridge.diffDelayMs = 1;
    const second = app.select({ path: 'b.txt', side: 'unstaged' });
    await Promise.all([first, second]);
    await new Promise((r) => setTimeout(r, 40));

    expect(app.selected).toEqual({ path: 'b.txt', side: 'unstaged' });
    expect(app.diff?.path).toBe('b.txt');
    expect(app.diffLoading).toBe(false);
  });

  it('選択が外れたあとに届いた応答も取り込まない', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt')];
      b.diffDelayMs = 20;
    });

    const pending = app.select({ path: 'a.txt', side: 'unstaged' });
    await app.stage({ kind: 'filtered', filter: { group: 'changes' } });
    await pending;
    await new Promise((r) => setTimeout(r, 40));

    expect(app.selected).toBeNull();
    expect(app.diff).toBeNull();
  });
});

describe('hunk / 行単位のステージ (対応表 #33 / #34)', () => {
  const hunk = { index: 0, header: "@@ -1,3 +1,3 @@", lineCount: 4, lines: null };

  /*
   * スクロールは別のファイルを表示したときだけ先頭へ戻す（2026-10-01）。
   * 同じファイルの読み直しで「読み込み中…」に差し替えると中身が縮み、位置が先頭に戻る。
   */
  it('同じファイルの読み直しでは読み込み表示に差し替えず、古い差分を出したまま取り直す', async () => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt'), entry('b.txt')];
    const base = bridge.build();
    /** diff を取りに行った瞬間の画面の状態。 */
    const seen: { loading: boolean; shown: string | null }[] = [];
    let app: AppState | null = null;
    app = await load({
      ...base,
      diffGet: (id, path, side) => {
        if (app !== null) seen.push({ loading: app.diffLoading, shown: app.diff?.path ?? null });
        return base.diffGet(id, path, side);
      },
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });
    seen.length = 0;

    await app.stageHunks([hunk]);

    // 読み直しの最中も a.txt の差分を出したまま（読み込み表示に差し替えていない）
    expect(seen).toEqual([{ loading: false, shown: 'a.txt' }]);
    expect(app.diffLoading).toBe(false);
    expect(app.diff?.path).toBe('a.txt');
  });

  it('別のファイルを選んだときは読み込み表示を出す（＝先頭から）', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    const pending = app.select({ path: 'b.txt', side: 'unstaged' });
    expect(app.diffLoading).toBe(true);
    await pending;
    expect(app.diffLoading).toBe(false);
  });

  it('選択中のファイルのパスを添えて送る', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    await app.stageHunks([hunk]);

    expect(bridge.countOf('stageHunks')).toBe(1);
    expect(bridge.lastArgsOf('stageHunks')?.[1]).toEqual({ path: 'a.txt', hunks: [hunk] });
  });

  it('アンステージも同じ形で送る', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });
    await app.select({ path: 'a.txt', side: 'staged' });

    await app.unstageHunks([hunk]);

    expect(bridge.countOf('unstageHunks')).toBe(1);
    expect(bridge.lastArgsOf('unstageHunks')?.[1]).toEqual({ path: 'a.txt', hunks: [hunk] });
  });

  it('選択が無いときや空のときは IPC を呼ばない', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt')];
    });

    await app.stageHunks([hunk]);
    await app.select({ path: 'a.txt', side: 'unstaged' });
    await app.stageHunks([]);

    expect(bridge.countOf('stageHunks')).toBe(0);
  });

  it('成功したら一覧と差分を取り直す（選択は動かさない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });
    const before = bridge.countOf('diffGet');

    await app.stageHunks([hunk]);

    expect(app.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(0);
    expect(bridge.countOf('diffGet')).toBeGreaterThan(before);
  });
});

describe('ブランチのマージ (対応表 #35)', () => {
  it('確認を求められたら内容を保持し、承認で confirmed つきに再送する', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'branchMerge';
    });

    await app.mergeBranch('topic');

    expect(app.pendingConfirmation?.confirmation.action).toBe('merge-branch');

    const branchesBefore = bridge.countOf('branchList');
    await app.acceptConfirmation();

    expect(bridge.confirmedCalls).toEqual(['branchMerge']);
    expect(app.pendingConfirmation).toBeNull();
    // main は #35 のあとに #3 を打っているので、その結果を読み直す（ahead/behind が変わる）
    expect(bridge.countOf('branchList')).toBe(branchesBefore + 1);
  });

  it('確認が不要な構成でもブランチ一覧を取り直す', async () => {
    const { app, bridge } = await boot();
    const branchesBefore = bridge.countOf('branchList');

    await app.mergeBranch('topic');

    expect(app.pendingConfirmation).toBeNull();
    expect(bridge.countOf('branchList')).toBe(branchesBefore + 1);
  });

  it('競合で失敗しても、ファイル一覧を読み直して競合ファイルを出す', async () => {
    const bridge = new FakeBridge();
    // main は失敗の直前に status を取り直している（#35 → #2）ので、その結果を読ませる
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      branchMerge: () => {
        bridge.changes = [entry('a.txt')];
        return Promise.resolve({
          ok: false,
          error: { kind: 'git-failed', message: 'コンフリクトが発生しました。競合を解決してください。' },
        });
      },
    };
    const app = await load(failing);
    const summariesBefore = bridge.countOf('statusGetSummary');

    await app.mergeBranch('topic');

    expect(app.error?.message).toContain('コンフリクトが発生しました');
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(summariesBefore);
    expect(app.changes.entries.map((e) => e?.path)).toEqual(['a.txt']);
  });

  /*
   * マージは ahead/behind を動かすので一覧が古くなる。main 側は既に取り直しているのに
   * renderer が読み直していなかったため、ブランチペインだけが古いまま残っていた。
   * **確認の後に再送する経路**にも付いていないと意味が無いので、そちらで検証する。
   */
  it('マージの承認後はブランチ一覧も取り直す（ahead/behind が動くため）', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'branchMerge';
    });
    await app.mergeBranch('topic');
    const before = bridge.countOf('branchList');

    await app.acceptConfirmation();

    expect(bridge.countOf('branchList')).toBe(before + 1);
  });

  it('キャンセルすると再送しない', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'branchMerge';
    });

    await app.mergeBranch('topic');
    app.cancelConfirmation();

    expect(app.pendingConfirmation).toBeNull();
    expect(bridge.confirmedCalls).toEqual([]);
    expect(bridge.countOf('branchMerge')).toBe(1);
  });
});

describe('リモート操作 (対応表 #22〜#25)', () => {
  it('フェッチはリモート名を渡し、ブランチ一覧も取り直す（ahead/behind が変わるため）', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('branchList');

    await app.fetch('origin');

    expect(bridge.lastArgsOf('remoteFetch')).toEqual(['s1', 'origin']);
    expect(bridge.countOf('branchList')).toBe(before + 1);
    expect(app.error).toBeNull();
  });

  it('プルはセッション id だけを渡す（どこから取るかは git の設定に委ねる）', async () => {
    const { app, bridge } = await boot();

    await app.pull();

    expect(bridge.lastArgsOf('remotePull')).toEqual(['s1']);
  });

  it('上流が無いブランチのプッシュは --set-upstream つきで送る（対応表 #25）', async () => {
    const { app, bridge } = await boot();

    await app.push('origin', 'feature', true);

    expect(bridge.lastArgsOf('remotePush')).toEqual([
      's1',
      { remote: 'origin', branch: 'feature', setUpstream: true },
    ]);
  });

  it('リモート一覧はセッションを開いたときに取る', async () => {
    const { app, bridge } = await boot((b) => {
      b.remotes = ['origin', 'upstream'];
    });

    expect(app.remotes).toEqual(['origin', 'upstream']);
    expect(bridge.countOf('remoteList')).toBe(1);
  });

  it('プッシュのダイアログはリモートが無ければ開かない', async () => {
    const { app } = await boot((b) => {
      b.remotes = [];
    });

    app.openPushDialog();

    expect(app.pushDialogOpen).toBe(false);
  });

  it('プッシュに成功したときだけダイアログを閉じる', async () => {
    const { app } = await boot();
    app.openPushDialog();
    expect(app.pushDialogOpen).toBe(true);

    await app.push('origin', 'main', false, () => app.closePushDialog());

    expect(app.pushDialogOpen).toBe(false);
  });

  it('プッシュに失敗したらダイアログは開いたままにする（条件を変えて試し直せる）', async () => {
    const bridge = new FakeBridge();
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      remotePush: () =>
        Promise.resolve({
          ok: false,
          error: { kind: 'git-failed', message: 'リモートに新しいコミットがあります' },
        }),
    };
    const app = await load(failing);
    app.openPushDialog();

    await app.push('origin', 'main', false, () => app.closePushDialog());

    expect(app.pushDialogOpen).toBe(true);
    expect(app.error?.message).toBe('リモートに新しいコミットがあります');
  });

  it('ターミナルで開くのはセッション id だけを渡す（パスは main が決める）', async () => {
    const { app, bridge } = await boot();

    await app.openTerminal();

    expect(bridge.lastArgsOf('shellOpenTerminal')).toEqual(['s1']);
    expect(app.error).toBeNull();
  });
});

describe('実行中の git コマンド (決定 26)', () => {
  it('開始で立ち、終了で消える', async () => {
    const { app, bridge } = await boot();

    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:1', args: ['fetch', 'origin'] });
    expect(app.runningCommand?.args).toEqual(['fetch', 'origin']);

    bridge.emitCommandEnd('s1:1');
    expect(app.runningCommand).toBeNull();
  });

  it('並行して走っているときは最後に始まったものを映す', async () => {
    const { app, bridge } = await boot();

    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:1', args: ['status'] });
    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:2', args: ['diff', 'a.txt'] });
    expect(app.runningCommand?.args).toEqual(['diff', 'a.txt']);

    // 後から始まったほうが先に終わっても、残っているものへ戻るだけ
    bridge.emitCommandEnd('s1:2');
    expect(app.runningCommand?.args).toEqual(['status']);
  });

  it('他のタブで走っているものは映さない', async () => {
    const { app, bridge } = await boot();

    bridge.emitCommandStart({ sessionId: 's2', opId: 's2:1', args: ['status'] });

    expect(app.runningCommand).toBeNull();
    // ただし取りこぼし防止のため、保持自体はしている
    expect(app.runningCommands).toHaveLength(1);
  });
});

/*
 * リポジトリを開く経路（決定 26 の見え方に直結する）。
 *
 * 巨大リポジトリでは #2 が終わるまで数十秒かかる。その間タブが現れないと、
 * 実行中の git はアクティブでないセッションのものになりコマンドバーに映らず、
 * 画面は前のタブのまま動かない——つまり固まったようにしか見えない。
 * だから「タブを先に立てて、アクティブにしてから読み込む」順序を守る。
 */
describe('リポジトリを開く（タブを先に立てる）', () => {
  /** 保留中の IPC を挟んだ状態で、溜まったマイクロタスクを流し切る。 */
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('読み込みが終わる前にタブが立ち、アクティブになり、読み込み帯が出る', async () => {
    const { app, bridge } = await boot((b) => {
      b.holdLoad = true;
    });

    const opening = app.openRepository();
    await flush();

    // まだ sessionLoad は返っていない
    expect(app.sessions.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(app.activeId).toBe('s3');
    expect(app.isUpdating('s3')).toBe(true);
    expect(app.isUpdating('s1')).toBe(false);

    bridge.releaseLoad();
    await opening;

    expect(app.isUpdating('s3')).toBe(false);
  });

  it('タブを立ててから読み込む順序で呼ぶ', async () => {
    const { app, bridge } = await boot();

    await app.openRepository();

    const names = bridge.calls.map((c) => c.name);
    const created = names.indexOf('sessionPickAndCreate');
    const loaded = names.indexOf('sessionLoad');
    expect(created).toBeGreaterThanOrEqual(0);
    expect(loaded).toBeGreaterThan(created);
    expect(bridge.lastArgsOf('sessionLoad')).toEqual(['s3']);
  });

  it('読み込み中に走る git はアクティブなタブのものとしてコマンドバーに映る', async () => {
    const { app, bridge } = await boot((b) => {
      b.holdLoad = true;
    });

    const opening = app.openRepository();
    await flush();
    // main は新しいセッションの id で実行中を通知してくる
    bridge.emitCommandStart({ sessionId: 's3', opId: 's3:1', args: ['status'] });

    expect(app.runningCommand?.args).toEqual(['status']);

    bridge.emitCommandEnd('s3:1');
    bridge.releaseLoad();
    await opening;
  });

  it('キャンセルされたらタブは増えない', async () => {
    const { app, bridge } = await boot((b) => {
      b.pickResult = null;
    });

    await app.openRepository();

    expect(app.sessions).toHaveLength(2);
    expect(app.activeId).toBe('s1');
    expect(bridge.countOf('sessionLoad')).toBe(0);
  });

  it('既に開いているリポジトリを選んだらタブを増やさず切り替える', async () => {
    const { app, bridge } = await boot((b) => {
      b.pickResult = { id: 's2', root: 'D:/repo-two', displayName: 'repo-two' };
    });

    await app.openRepository();

    expect(app.sessions).toHaveLength(2);
    expect(app.activeId).toBe('s2');
    expect(bridge.countOf('sessionActivate')).toBe(1);
  });
});

/*
 * タブの読み込み帯の発動条件（docs/01-architecture.md 8 章）。
 *
 * 帯の意味は「このタブに出ている内容は古く、まもなく変わる」。
 * 時間の規則は tabActivity.test.ts で確かめるので、ここでは 0 にして「いつ・どのタブに立つか」だけを見る。
 */
describe('タブの読み込み帯（発動条件）', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('未読込のタブへ切り替えると、main の応答より先に切り替わって帯が出る', async () => {
    const { app, bridge } = await boot((b) => {
      b.holdCall('sessionActivate');
    });

    const switching = app.activate('s2');
    await flush();

    // main はまだ #2 〜 #4 を走らせている。表示は既に s2（実行中の git がコマンドバーに映る）
    expect(app.activeId).toBe('s2');
    expect(app.isUpdating('s2')).toBe(true);
    expect(app.isUpdating('s1')).toBe(false);

    bridge.releaseCall('sessionActivate');
    await switching;

    expect(app.isUpdating('s2')).toBe(false);
  });

  it('読み込み済みのタブへの切替では帯を出さない', async () => {
    const { app, bridge } = await boot();
    await app.activate('s2');

    bridge.holdCall('sessionActivate');
    const back = app.activate('s1');
    await flush();
    expect(app.isUpdating('s1')).toBe(false);

    bridge.releaseCall('sessionActivate');
    await back;
    expect(app.activeId).toBe('s1');
  });

  it('選択に伴う git（diff / show / log）では出さず、状態系の git では出す', async () => {
    const { app, bridge } = await boot();

    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:1', args: ['diff', 'a.txt'] });
    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:2', args: ['show', 'abc1234'] });
    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:3', args: ['log'] });
    expect(app.isUpdating('s1')).toBe(false);

    // ウィンドウ復帰時の自動更新（main が自発的に走らせる。renderer に意図は無い）
    bridge.emitCommandStart({ sessionId: 's1', opId: 's1:4', args: ['status'] });
    expect(app.isUpdating('s1')).toBe(true);

    bridge.emitCommandEnd('s1:4');
    expect(app.isUpdating('s1')).toBe(false);
  });

  it('非アクティブなタブで走る git でも、そのタブに帯が出る', async () => {
    const { app, bridge } = await boot();

    bridge.emitCommandStart({ sessionId: 's2', opId: 's2:1', args: ['fetch', 'origin'] });

    expect(app.isUpdating('s2')).toBe(true);
    expect(app.isUpdating('s1')).toBe(false);

    bridge.emitCommandEnd('s2:1');
    expect(app.isUpdating('s2')).toBe(false);
  });

  it('操作中に別のタブへ移っても、帯と反映は操作を始めたタブに付く', async () => {
    const { app, bridge } = await boot();
    bridge.holdCall('remoteFetch');

    const fetching = app.fetch('origin');
    await flush();
    expect(app.isUpdating('s1')).toBe(true);

    await app.activate('s2');
    expect(app.isUpdating('s1')).toBe(true);
    expect(app.isUpdating('s2')).toBe(false);

    const mark = bridge.calls.length;
    bridge.releaseCall('remoteFetch');
    await fetching;

    expect(app.isUpdating('s1')).toBe(false);
    // 終了時のアクティブなタブ（s2）を読み直していない
    const after = bridge.calls.slice(mark).map((c) => c.name);
    expect(after).not.toContain('statusGetSummary');
    expect(after).not.toContain('branchList');

    // s1 のキャッシュ（fetch 前の表示）は捨ててあるので、戻ると main のスナップショットを読み直す
    const pagesBefore = bridge.countOf('statusGetPage');
    await app.activate('s1');
    expect(bridge.countOf('statusGetPage')).toBeGreaterThan(pagesBefore);
  });

  it('操作中に離れなかったタブは、これまでどおりその場で反映する', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('branchList');

    await app.fetch('origin');

    expect(bridge.countOf('branchList')).toBe(before + 1);
    expect(app.isUpdating('s1')).toBe(false);
  });

  it('確認待ちの間は帯を出さない', async () => {
    const { app } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
      b.requireConfirmation = 'commit';
    });
    app.commitMessage = 'やり直す';
    app.amend = true;

    await app.commit();

    expect(app.pendingConfirmation).not.toBeNull();
    expect(app.isUpdating('s1')).toBe(false);
  });

  it('タブを閉じたら帯も消す', async () => {
    const { app, bridge } = await boot();
    bridge.emitCommandStart({ sessionId: 's2', opId: 's2:1', args: ['fetch', 'origin'] });
    expect(app.isUpdating('s2')).toBe(true);

    await app.closeTab('s2');

    expect(app.isUpdating('s2')).toBe(false);
  });
});

/*
 * 「リポジトリを開く」のポップアップとクローン（対応表 #37）。
 * クローン後のタブの立ち方はローカルを開くときと同じ 2 段階（#37 → #1、その後 #2 〜 #4）。
 */
describe('リポジトリを開く口（ポップアップ）とクローン', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const request = { url: 'https://example.com/owner/cloned.git', parentDir: 'D:/work', name: 'cloned', mode: 'normal' as const };
  const hint = { id: 'destination-exists', title: '保存先に同じ名前のフォルダがあり、空ではありません', body: '戻る', commands: [] };

  it('ポップアップは位置を持って開き、閉じると null に戻る', async () => {
    const { app } = await boot();

    app.showOpenRepositoryMenu(12, 34);
    expect(app.openRepoMenu).toEqual({ x: 12, y: 34 });

    app.closeOpenRepositoryMenu();
    expect(app.openRepoMenu).toBeNull();
  });

  it('クローンに成功してもダイアログは閉じず結果を出し、タブを立ててから読み込む', async () => {
    const { app, bridge } = await boot();
    app.openCloneDialog();
    app.confirmClone(request);

    await app.cloneRepository(request);

    // 完了表示と推奨コマンドを読ませるため、自動では閉じない（決定 9）
    expect(app.cloneDialogOpen).toBe(true);
    expect(app.cloneConfirm).toEqual(request);
    expect(app.cloneOutcome?.result).toBe('succeeded');
    expect(app.cloning).toBe(false);
    expect(app.error).toBeNull();
    expect(app.sessions.map((s) => s.id)).toEqual(['s1', 's2', 's4']);
    expect(app.activeId).toBe('s4');
    expect(bridge.lastArgsOf('sessionCloneAndCreate')).toEqual([request]);
    const names = bridge.calls.map((c) => c.name);
    expect(names.indexOf('sessionLoad')).toBeGreaterThan(names.indexOf('sessionCloneAndCreate'));
    expect(bridge.lastArgsOf('sessionLoad')).toEqual(['s4']);

    app.closeCloneDialog();
    expect(app.cloneDialogOpen).toBe(false);
    expect(app.cloneOutcome).toBeNull();
    expect(app.cloneConfirm).toBeNull();
  });

  /*
   * 実アプリでは確認ダイアログが $state に入った cloneConfirm（Proxy）を渡してくる。
   * Proxy は IPC の structured clone を通らず「An object could not be cloned.」で git の前に落ちていた。
   * テスト（vitest）ではブラウザ用の Svelte 実行時が使われず $state が Proxy にならないので、
   * 同じ形を自前の Proxy で作って渡す。
   */
  it('Proxy（$state の中身）を渡しても、IPC に送れる形に組み直して届ける', async () => {
    const { app, bridge } = await boot();
    app.openCloneDialog();
    const proxied = new Proxy({ ...request }, {});
    // 前提: Proxy はそのままでは structured clone を通らない
    expect(() => structuredClone(proxied)).toThrow();

    await app.cloneRepository(proxied);

    expect(app.error).toBeNull();
    expect(app.cloneOutcome?.result).toBe('succeeded');
    expect(bridge.lastArgsOf('sessionCloneAndCreate')).toEqual([request]);
  });

  it('入力検証の違反（ok: false）だけはエラー帯に出し、結果は出さない', async () => {
    const { app, bridge } = await boot((b) => {
      b.cloneError = { kind: 'internal', message: '保存先フォルダが見つかりません。' };
    });
    app.openCloneDialog();
    app.confirmClone(request);

    await app.cloneRepository(request);

    expect(app.cloneDialogOpen).toBe(true);
    expect(app.cloneOutcome).toBeNull();
    expect(app.error?.message).toContain('保存先フォルダ');
    expect(app.sessions).toHaveLength(2);
    expect(bridge.countOf('sessionLoad')).toBe(0);
  });

  it('クローンできなかった（failed）ときはエラー帯に出さず、ヒントを結果に持ち、入力へ戻れる', async () => {
    const { app, bridge } = await boot((b) => {
      b.cloneOutcome = { ...b.cloneOutcome, result: 'failed', session: null, hints: [hint] };
    });
    app.openCloneDialog();
    app.confirmClone(request);

    await app.cloneRepository(request);

    expect(app.error).toBeNull();
    expect(app.cloneOutcome?.hints).toEqual([hint]);
    expect(app.sessions).toHaveLength(2);
    expect(bridge.countOf('sessionLoad')).toBe(0);

    app.backToCloneForm();
    expect(app.cloneConfirm).toBeNull();
    expect(app.cloneOutcome).toBeNull();
    expect(app.cloneDialogOpen).toBe(true);
  });

  it('途中で失敗しても（partial）タブは立つ。入力へは戻れず、閉じるだけ', async () => {
    const { app } = await boot((b) => {
      b.cloneOutcome = { ...b.cloneOutcome, result: 'partial', followUps: ['git fetch --unshallow'] };
    });
    app.openCloneDialog();
    app.confirmClone(request);

    await app.cloneRepository(request);

    expect(app.sessions.map((s) => s.id)).toContain('s4');
    app.backToCloneForm();
    expect(app.cloneConfirm).toEqual(request);
    expect(app.cloneOutcome?.result).toBe('partial');
  });

  it('段階表はクローン中だけ映し、実行中は閉じられない。キャンセルは main へ 1 回だけ届く', async () => {
    const { app, bridge } = await boot((b) => {
      b.holdClone = true;
    });
    app.openCloneDialog();
    app.confirmClone(request);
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
    bridge.emitCloneProgress({ opId: 'clone:0', stages });
    expect(app.cloneStages).toBeNull();

    const cloning = app.cloneRepository(request);
    await flush();
    expect(app.cloning).toBe(true);

    bridge.emitCloneProgress({ opId: 'clone:1', stages });
    expect(app.cloneStages).toEqual(stages);

    app.closeCloneDialog();
    expect(app.cloneDialogOpen).toBe(true);

    await app.cancelClone();
    await app.cancelClone();
    expect(bridge.countOf('cloneCancel')).toBe(1);
    expect(app.cancellingClone).toBe(true);

    bridge.releaseClone();
    await cloning;
    expect(app.cancellingClone).toBe(false);
    // 結果の段階表が空（fake）なら、届いていた表を残す
    expect(app.cloneStages).toEqual(stages);
    expect(app.cloneDialogOpen).toBe(true);
  });

  it('実行中でなければキャンセルは何もしない', async () => {
    const { app, bridge } = await boot();
    await app.cancelClone();
    expect(bridge.countOf('cloneCancel')).toBe(0);
  });

  it('保存先の選択をキャンセルしたら null', async () => {
    const { app, bridge } = await boot((b) => {
      b.clonePickResult = null;
    });

    expect(await app.pickCloneDirectory()).toBeNull();
    expect(bridge.countOf('clonePickDirectory')).toBe(1);
  });

  it('決定で確認に進み（git は動かない）、戻ると入力に戻る。閉じると確認も消える', async () => {
    const { app, bridge } = await boot();
    app.openCloneDialog();

    app.confirmClone(request);
    expect(app.cloneConfirm).toEqual(request);
    expect(bridge.countOf('sessionCloneAndCreate')).toBe(0);

    app.backToCloneForm();
    expect(app.cloneConfirm).toBeNull();
    expect(app.cloneDialogOpen).toBe(true);

    app.confirmClone(request);
    app.closeCloneDialog();
    expect(app.cloneDialogOpen).toBe(false);
    expect(app.cloneConfirm).toBeNull();
  });

  it('実行中は確認から戻れない。終わった後も確認（結果）は残る', async () => {
    const { app, bridge } = await boot((b) => {
      b.holdClone = true;
    });
    app.openCloneDialog();
    app.confirmClone(request);

    const cloning = app.cloneRepository(request);
    await flush();
    app.backToCloneForm();
    expect(app.cloneConfirm).toEqual(request);

    bridge.releaseClone();
    await cloning;
    expect(app.cloneConfirm).toEqual(request);
    expect(app.cloneDialogOpen).toBe(true);
  });
});

describe('コミットログモード（決定 27）', () => {
  it('モードを切り替えると設定に永続化される', async () => {
    const { app, bridge } = await boot();

    expect(app.viewMode).toBe('diff');
    await app.setViewMode('log');

    expect(app.viewMode).toBe('log');
    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ viewMode: 'log' }]);
  });

  it('モードに入るまで履歴は取らない（見えていないものに git を使わない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111'), commit('bbb2222')];
    });

    // 起動しただけでは #20 は走らない
    expect(bridge.countOf('logGetPage')).toBe(0);

    await app.ensureLog();
    expect(bridge.countOf('logGetPage')).toBe(1);
    expect(app.commits.map((c) => c.oid)).toEqual(['aaa1111', 'bbb2222']);
    // ページ全体より少なく返ったので、これ以上は無い
    expect(app.logComplete).toBe(true);
  });

  it('取得済みなら ensureLog は IPC を呼ばない', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });

    await app.ensureLog();
    await app.ensureLog();

    expect(bridge.countOf('logGetPage')).toBe(1);
  });

  it('末尾まで読むと skip 付きで次のページを取り、最後まで来たら止まる', async () => {
    const { app, bridge } = await boot((b) => {
      b.settings = { ...b.settings, logPageSize: 2 };
      b.commits = [commit('c1'), commit('c2'), commit('c3')];
    });

    await app.ensureLog();
    expect(app.commits).toHaveLength(2);
    expect(app.logComplete).toBe(false);

    await app.loadMoreLog();
    expect(bridge.lastArgsOf('logGetPage')).toEqual(['s1', 2]);
    expect(app.commits.map((c) => c.oid)).toEqual(['c1', 'c2', 'c3']);
    // 1 件しか返らなかった（ページ未満）ので打ち止め
    expect(app.logComplete).toBe(true);

    await app.loadMoreLog();
    expect(bridge.countOf('logGetPage')).toBe(2);
  });

  it('コミットを選ぶと変更ファイル一覧を 1 回だけ取る', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
      b.commitFiles = [{ status: 'M', path: 'src/a.ts', origPath: null }];
    });

    await app.ensureLog();
    await app.selectCommit('aaa1111');

    expect(bridge.lastArgsOf('commitGetFiles')).toEqual(['s1', 'aaa1111']);
    expect(app.commitFiles.map((f) => f.path)).toEqual(['src/a.ts']);
    // ファイルを選ぶまで diff は取らない
    expect(bridge.countOf('commitGetDiff')).toBe(0);

    // 同じコミットを選び直しても git は増えない
    await app.selectCommit('aaa1111');
    expect(bridge.countOf('commitGetFiles')).toBe(1);
  });

  it('ファイルを選ぶとそのコミットの diff を取る', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
      b.commitFiles = [{ status: 'M', path: 'src/a.ts', origPath: null }];
    });

    await app.ensureLog();
    await app.selectCommit('aaa1111');
    await app.selectCommitPath('src/a.ts');

    expect(bridge.lastArgsOf('commitGetDiff')).toEqual(['s1', 'aaa1111', 'src/a.ts']);
    expect(app.commitDiff?.path).toBe('src/a.ts');
    // 過去のコミットからはステージできない
    expect(app.commitDiff?.hunkStageable).toBe(false);
  });

  it('表示中のファイルを選び直しても取り直さない（スクロールを先頭に戻さない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
      b.commitFiles = [{ status: 'M', path: 'src/a.ts', origPath: null }];
    });

    await app.ensureLog();
    await app.selectCommit('aaa1111');
    await app.selectCommitPath('src/a.ts');
    await app.selectCommitPath('src/a.ts');

    expect(bridge.countOf('commitGetDiff')).toBe(1);
  });

  it('別のコミットを選ぶと、前のコミットのファイル選択と差分は消える', async () => {
    const { app } = await boot((b) => {
      b.commits = [commit('aaa1111'), commit('bbb2222')];
      b.commitFiles = [{ status: 'M', path: 'src/a.ts', origPath: null }];
    });

    await app.ensureLog();
    await app.selectCommit('aaa1111');
    await app.selectCommitPath('src/a.ts');
    expect(app.commitDiff).not.toBeNull();

    await app.selectCommit('bbb2222');
    expect(app.selectedCommitPath).toBeNull();
    expect(app.commitDiff).toBeNull();
  });

  it('更新ボタンは、コミットログモードのときだけ履歴も取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });

    // 差分モードのままなら #20 は走らない
    await app.refresh('full');
    expect(bridge.countOf('logGetPage')).toBe(0);

    await app.setViewMode('log');
    await app.refresh('full');
    expect(bridge.countOf('logGetPage')).toBe(1);
  });

  it('タブを切り替えても履歴を取り直さない（保持しているものを見せる）', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });

    await app.ensureLog();
    await app.selectCommit('aaa1111');
    expect(bridge.countOf('logGetPage')).toBe(1);

    await app.activate('s2');
    expect(app.commits).toHaveLength(0);
    expect(app.selectedCommit).toBeNull();

    await app.activate('s1');
    expect(app.commits.map((c) => c.oid)).toEqual(['aaa1111']);
    expect(app.selectedCommit).toBe('aaa1111');
    // s1 に戻っても #20 は増えない
    expect(bridge.countOf('logGetPage')).toBe(1);
  });
});

describe('HEAD の件名（リポジトリタブに出す）', () => {
  it('status 由来のブランチ名で一覧を引き、件名を返す', async () => {
    const { app } = await boot((b) => {
      b.branches = [
        branch('main', { isHead: true, oid: 'aaa', subject: 'main の件名' }),
        branch('other', { oid: 'bbb', subject: 'other の件名' }),
      ];
      b.head = { oid: 'aaa', branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };
    });

    expect(app.headSubject).toBe('main の件名');
  });

  /*
   * 切替直後は一覧を取り直さない（#12 → #2）ので、一覧の isHead は前のブランチに付いたまま。
   * isHead を信じると別のブランチの件名を出してしまう。判定は必ず status 由来で行う。
   */
  it('一覧の isHead が古くても、status が指すブランチの件名を出す', async () => {
    const { app } = await boot((b) => {
      b.branches = [
        branch('main', { isHead: true, oid: 'aaa', subject: '古い HEAD の件名' }),
        branch('feature', { oid: 'bbb', subject: '切り替えた先の件名' }),
      ];
      // status だけが新しい（feature へ切り替えた直後の状態）
      b.head = { oid: 'bbb', branch: 'feature', detached: false, upstream: null, ahead: 0, behind: 0 };
    });

    expect(app.headSubject).toBe('切り替えた先の件名');
  });

  it('detached HEAD では oid の一致で探す', async () => {
    const { app } = await boot((b) => {
      b.branches = [branch('main', { oid: 'ccc', subject: 'その位置の件名' })];
      b.head = { oid: 'ccc', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });

    expect(app.headSubject).toBe('その位置の件名');
  });

  it('どのブランチの先端でもない位置なら null（タブには件名を出さない）', async () => {
    const { app } = await boot((b) => {
      b.branches = [branch('main', { oid: 'aaa', subject: 'main の件名' })];
      b.head = { oid: 'zzz', branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
    });

    expect(app.headSubject).toBeNull();
  });

  it('コミットがまだ無いリポジトリでは null', async () => {
    const { app } = await boot((b) => {
      b.head = { oid: null, branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };
    });

    expect(app.headSubject).toBeNull();
  });

  it('「現在のブランチ履歴のみ」を切り替えると設定を保存し、ログモードなら履歴を取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });
    await app.setViewMode('log');
    await app.ensureLog();
    const before = bridge.countOf('logGetPage');

    await app.setLogCurrentBranchOnly(true);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ logCurrentBranchOnly: true }]);
    expect(app.settings?.logCurrentBranchOnly).toBe(true);
    expect(bridge.countOf('logGetPage')).toBe(before + 1);
  });

  it('タブへの現在情報の表示は設定で切れる（既定はオン）', async () => {
    const { app, bridge } = await boot();

    expect(app.settings?.tabShowCurrentInfo).toBe(true);
    await app.setTabShowCurrentInfo(false);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ tabShowCurrentInfo: false }]);
    expect(app.settings?.tabShowCurrentInfo).toBe(false);
  });
});

describe('更新通知（決定 29）', () => {
  it('起動時に updateGetState を取り、取りこぼしに備える', async () => {
    const { app, bridge } = await boot((b) => {
      b.updateState = { outcome: 'new-version', version: '9.9.9' };
    });

    expect(bridge.countOf('updateGetState')).toBe(1);
    expect(app.updateState).toEqual({ outcome: 'new-version', version: '9.9.9' });
    expect(app.hasUpdateAvailable).toBe(true);
  });

  it('onUpdateAvailable の通知で状態が変わる（本体表示後の自動確認の分）', async () => {
    const { app, bridge } = await boot();

    expect(app.hasUpdateAvailable).toBe(false);
    bridge.emitUpdateAvailable('2.0.0');

    expect(app.updateState).toEqual({ outcome: 'new-version', version: '2.0.0' });
    expect(app.hasUpdateAvailable).toBe(true);
  });

  it('今すぐ確認は checkingUpdate を立ててから戻し、結果を反映する', async () => {
    const { app, bridge } = await boot((b) => {
      b.updateState = { outcome: 'new-version', version: '3.0.0' };
    });

    const promise = app.checkForUpdatesNow();
    expect(app.checkingUpdate).toBe(true);
    await promise;

    expect(app.checkingUpdate).toBe(false);
    expect(bridge.countOf('updateCheckNow')).toBe(1);
    expect(app.updateState.version).toBe('3.0.0');
  });

  it('ダウンロードページを開く。main へ URL や tag を渡さない（引数無しの呼び出し）', async () => {
    const { app, bridge } = await boot();

    await app.openUpdateReleasePage();

    expect(bridge.lastArgsOf('updateOpenReleasePage')).toEqual([]);
  });

  it('この版は通知しない。バッジが下がる', async () => {
    const { app, bridge } = await boot((b) => {
      b.updateState = { outcome: 'new-version', version: '9.9.9' };
    });
    expect(app.hasUpdateAvailable).toBe(true);

    await app.dismissUpdate();

    expect(bridge.countOf('updateDismiss')).toBe(1);
    expect(app.hasUpdateAvailable).toBe(false);
  });

  it('自動確認オンオフの永続化', async () => {
    const { app, bridge } = await boot();

    await app.setCheckForUpdates(false);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ checkForUpdates: false }]);
    expect(app.settings?.checkForUpdates).toBe(false);
  });
});

/*
 * 設定の書き込みが互いを巻き戻さないこと。
 *
 * settingsUpdate の応答（result.value）は **main がその patch を適用した時点のスナップショット**なので、
 * 丸ごと `this.settings` に代入すると、それ以降に renderer 側で積んだローカルな変更が消える。
 * 実際の症状は「ペイン幅をドラッグするたびにブランチペインのフォルダが畳まれる」。
 */
describe('設定の書き込み（送ったキーだけを重ねる）', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('遅い setLeftWidth の応答が、後から来た setBranchExpanded の楽観更新を潰さない', async () => {
    const { app, bridge } = await boot();
    bridge.deferSettingsUpdate();

    // 幅のドラッグ（応答は保留させる）→ その間にフォルダを展開する
    const width = app.setLeftWidth(300);
    await flush();
    const expanded = app.setBranchExpanded(['local:obana']);
    await flush();

    // 楽観更新で三角はもう開いている
    expect(app.branchExpanded).toEqual(['local:obana']);
    expect(bridge.pendingSettingsUpdates).toBe(2);

    // 先に投げた幅の応答が後から届く。main のスナップショットは展開状態をまだ知らない
    bridge.resolveSettingsUpdate();
    await width;

    expect(app.branchExpanded).toEqual(['local:obana']);
    expect(app.settings?.paneWidths.left).toBe(300);

    bridge.resolveSettingsUpdate();
    await expanded;

    expect(app.branchExpanded).toEqual(['local:obana']);
    expect(app.settings?.paneWidths.left).toBe(300);
  });

  it('setBranchExpanded が reject しても見た目が戻り、履歴に残る', async () => {
    const { app, bridge } = await boot();
    bridge.deferSettingsUpdate();

    const pending = app.setBranchExpanded(['local:obana']);
    await flush();
    expect(app.branchExpanded).toEqual(['local:obana']);

    bridge.rejectSettingsUpdate(new Error('設定を保存できませんでした'));
    // reject を拾えていないと、ここで unhandled rejection になって以降へ進まない
    await pending;

    expect(app.branchExpanded).toEqual([]);
    expect(app.error?.message).toContain('設定を保存できませんでした');
    expect(app.errorLog.map((e) => e.message)).toContain('設定を保存できませんでした');
  });

  it('保存できなかった（ok: false）ときも見た目を戻して履歴に残す', async () => {
    const bridge = new FakeBridge();
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      settingsUpdate: () =>
        Promise.resolve({ ok: false, error: { kind: 'internal', message: '設定ファイルを書けません' } }),
    };
    const app = await load(failing);

    await app.setBranchExpanded(['local:obana']);

    expect(app.branchExpanded).toEqual([]);
    expect(app.errorLog.map((e) => e.message)).toEqual(['設定ファイルを書けません']);
  });

  /*
   * 実アプリでは branchExpanded の値（配列）が $state の Proxy のまま入っている。
   * リポジトリを 2 つ以上開いて両方に展開状態があると、他リポジトリの Proxy 配列が
   * そのまま辞書にコピーされ、contextBridge の structured clone で落ちる。
   * （クローン要求の Proxy と同じ問題。テストでは $state が Proxy にならないので自前で作る）
   */
  it('branchExpanded に $state の Proxy が混ざっても、IPC に送れる形に組み直して届ける', async () => {
    const { app, bridge } = await boot();
    const base = app.settings;
    if (base === null) throw new Error('設定が読み込まれていない');

    const otherRepo = new Proxy(['local:other'], {});
    expect(() => structuredClone({ 'D:/repo-two': otherRepo })).toThrow();
    app.settings = { ...base, branchExpanded: { 'D:/repo-two': otherRepo } };

    await app.setBranchExpanded(new Proxy(['local:obana'], {}));

    expect(app.error).toBeNull();
    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([
      { branchExpanded: { 'D:/repo-one': ['local:obana'], 'D:/repo-two': ['local:other'] } },
    ]);
    expect(app.branchExpanded).toEqual(['local:obana']);
  });

  it('展開状態を空にするとそのリポジトリのキーごと消す', async () => {
    const { app, bridge } = await boot();

    await app.setBranchExpanded(['local:obana']);
    await app.setBranchExpanded([]);

    expect(bridge.lastArgsOf('settingsUpdate')).toEqual([{ branchExpanded: {} }]);
    expect(app.branchExpanded).toEqual([]);
  });
});

/*
 * ブランチが増減・移動する操作の後はブランチ一覧も取り直す。
 * renderer は main のスナップショットを読むだけなので git は増えない（#3 は main が済ませている）。
 */
describe('ブランチ操作のあとのブランチ一覧', () => {
  it('ブランチ作成の成功後はブランチ一覧を取り直す（作ったブランチは #3 にしか現れない）', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('branchList');

    await app.createBranch('obana/topic', 'main');

    expect(bridge.countOf('branchList')).toBe(before + 1);
  });

  it('ブランチ作成が失敗したら取り直さない', async () => {
    const bridge = new FakeBridge();
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      branchCreate: () =>
        Promise.resolve({ ok: false, error: { kind: 'git-failed', message: '同名のブランチが既に存在します' } }),
    };
    const app = await load(failing);
    const before = bridge.countOf('branchList');

    await app.createBranch('main', 'main');

    expect(bridge.countOf('branchList')).toBe(before);
  });

  it('マージの成功後はブランチ一覧を取り直す（ahead/behind が動く）', async () => {
    const { app, bridge } = await boot();
    const before = bridge.countOf('branchList');

    await app.mergeBranch('topic');

    expect(bridge.countOf('branchList')).toBe(before + 1);
  });

  /*
   * 失敗時の読み直しは**どこまで進んだか**で範囲が違う（#operate の reloadOnFailure）。
   * マージは枝の先端が動かないまま競合するので、一覧までは読み直さない。
   * プルは fetch の分だけ追跡枝が動いているので、成功時と同じ範囲を読み直す。
   */
  it('マージが競合で失敗しても、ブランチ一覧までは取り直さない（枝の先端は動いていない）', async () => {
    const bridge = new FakeBridge();
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      branchMerge: () => {
        bridge.changes = [entry('a.txt')];
        return Promise.resolve({ ok: false, error: { kind: 'git-failed', message: 'コンフリクトが発生しました。' } });
      },
    };
    const app = await load(failing);
    const before = bridge.countOf('branchList');
    const summariesBefore = bridge.countOf('statusGetSummary');

    await app.mergeBranch('topic');

    // 競合ファイルを出すための status は読み直すが、一覧は読み直さない
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(summariesBefore);
    expect(bridge.countOf('branchList')).toBe(before);
  });

  it('プルが競合で失敗したときはブランチ一覧も取り直す（fetch の分だけ追跡枝が動く）', async () => {
    const bridge = new FakeBridge();
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      remotePull: () => {
        bridge.changes = [entry('a.txt')];
        return Promise.resolve({ ok: false, error: { kind: 'git-failed', message: 'コンフリクトが発生しました。' } });
      },
    };
    const app = await load(failing);
    const before = bridge.countOf('branchList');

    await app.pull();

    expect(bridge.countOf('branchList')).toBe(before + 1);
    expect(app.changes.entries.map((e) => e?.path)).toEqual(['a.txt']);
  });

  it('確認待ちで止まったマージでは取り直さない（承認して実行されたら取り直す）', async () => {
    const { app, bridge } = await boot((b) => {
      b.requireConfirmation = 'branchMerge';
    });
    const before = bridge.countOf('branchList');

    await app.mergeBranch('topic');
    expect(app.pendingConfirmation).not.toBeNull();
    expect(bridge.countOf('branchList')).toBe(before);

    await app.acceptConfirmation();
    expect(bridge.countOf('branchList')).toBe(before + 1);
  });
});

/*
 * 書き込み操作の後の履歴（docs/02-git-command-map.md の例外表）。
 * コミットログモードで見ているときだけ #20 を足す。差分モードでは保持分を捨てるだけ（git は 0 回）。
 */
describe('書き込み操作の後の履歴', () => {
  it('差分モードでは pull のあとに履歴を取り直さない（見えていないものに git を使わない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });

    await app.pull();

    expect(bridge.countOf('logGetPage')).toBe(0);
  });

  it('コミットログモードでは pull のあとに履歴を取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });
    await app.setViewMode('log');
    await app.ensureLog();
    const before = bridge.countOf('logGetPage');

    await app.pull();

    expect(bridge.countOf('logGetPage')).toBe(before + 1);
  });

  it('コミットログモードでは、競合で失敗した pull のあとも履歴を取り直す', async () => {
    const bridge = new FakeBridge();
    bridge.commits = [commit('aaa1111')];
    const failing: FeatherTreeBridge = {
      ...bridge.build(),
      remotePull: () =>
        Promise.resolve({ ok: false, error: { kind: 'git-failed', message: 'コンフリクトが発生しました。' } }),
    };
    const app = await load(failing);
    await app.setViewMode('log');
    await app.ensureLog();
    const before = bridge.countOf('logGetPage');

    await app.pull();

    // #20 は --all なので、HEAD が進んでいなくても追跡枝が動けば古くなる
    expect(bridge.countOf('logGetPage')).toBe(before + 1);
  });

  it('差分モードでは保持している履歴を捨て、モードに入った瞬間に取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.commits = [commit('aaa1111')];
    });
    await app.setViewMode('log');
    await app.ensureLog();
    await app.setViewMode('diff');
    const before = bridge.countOf('logGetPage');

    app.commitMessage = 'コミットする';
    app.amend = true;
    await app.commit();

    expect(bridge.countOf('logGetPage')).toBe(before);
    expect(app.commits).toHaveLength(0);

    // モードに戻った瞬間に取り直す
    await app.ensureLog();
    expect(bridge.countOf('logGetPage')).toBe(before + 1);
  });
});

/*
 * エラーは履歴にする（docs/01-architecture.md 5 章）。
 * 帯（app.error）は残すが、次の操作を始めた時点で消す——原因が解消した後も出っぱなしにしないため。
 */
describe('エラーの履歴', () => {
  const failingStage = async (): Promise<{ app: AppState; bridge: FakeBridge }> => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt')];
    const app = await load({
      ...bridge.build(),
      stage: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: '失敗しました', detail: 'fatal: something' },
        }),
    });
    return { app, bridge };
  };

  it('次の操作を始めると帯は消えるが、履歴には残る', async () => {
    const { app } = await failingStage();

    await app.stage({ kind: 'all' });
    expect(app.error?.message).toBe('失敗しました');
    expect(app.errorLog).toHaveLength(1);
    expect(app.errorLog[0]?.sessionId).toBe('s1');
    expect(app.errorLog[0]?.detail).toBe('fatal: something');
    expect(typeof app.errorLog[0]?.at).toBe('number');

    // 成功する別の操作を始める
    await app.unstage({ kind: 'all' });

    expect(app.error).toBeNull();
    expect(app.errorLog.map((e) => e.message)).toEqual(['失敗しました']);
  });

  it('新しい順に並び、id は重ならない。上限を超えた分は捨てる', async () => {
    const { app } = await failingStage();

    for (let i = 0; i < 55; i += 1) await app.stage({ kind: 'all' });

    expect(app.errorLog).toHaveLength(50);
    const ids = app.errorLog.map((e) => e.id);
    expect(new Set(ids).size).toBe(50);
    // 新しい順（id が単調増加なので先頭が最大）
    expect(ids[0]).toBeGreaterThan(ids[49] ?? 0);
  });

  it('履歴は明示的に消せる（帯とは独立）', async () => {
    const { app } = await failingStage();

    await app.stage({ kind: 'all' });
    app.clearErrorLog();

    expect(app.errorLog).toEqual([]);
    expect(app.error?.message).toBe('失敗しました');
  });
});

describe('busy（並行する操作）', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('並行する 2 つの操作で busy が正しく上がり下がりする', async () => {
    const { app, bridge } = await boot();
    bridge.holdCall('remoteFetch');

    const fetching = app.fetch('origin');
    await flush();
    expect(app.busy).toBe(true);

    // 先に終わる別の操作が、まだ走っている fetch の busy を解除してはいけない
    await app.openTerminal();
    expect(app.busy).toBe(true);

    bridge.releaseCall('remoteFetch');
    await fetching;
    expect(app.busy).toBe(false);
  });

  it('リポジトリを開いている間は busy になる（手がかりゼロで固まって見えないように）', async () => {
    const { app, bridge } = await boot((b) => {
      b.holdLoad = true;
    });

    const opening = app.openRepository();
    await flush();
    expect(app.busy).toBe(true);

    bridge.releaseLoad();
    await opening;
    expect(app.busy).toBe(false);
  });
});

describe('選択の維持（ページング）と diff の失敗', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('2 ページ目以降を選んでいても、更新で選択が外れない', async () => {
    const { app } = await boot((b) => {
      b.changes = Array.from({ length: 300 }, (_, i) => entry(`f${String(i).padStart(3, '0')}.txt`));
    });
    // 仮想リストのスクロールで 2 ページ目を読み、その中の 1 件を選ぶ
    await app.loadMore('changes', 200);
    await app.select({ path: 'f250.txt', side: 'unstaged' });

    await app.refresh('full');

    expect(app.selected).toEqual({ path: 'f250.txt', side: 'unstaged' });
  });

  it('追加ページの要求中に来た次の要求は捨てる（スクロール中に要求が重ならない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = Array.from({ length: 700 }, (_, i) => entry(`f${String(i).padStart(3, '0')}.txt`));
    });
    const pageCalls = (): number => bridge.calls.filter((c) => c.name === 'statusGetPage').length;
    const before = pageCalls();

    bridge.holdCall('statusGetPage');
    const first = app.loadMore('changes', 200);
    await flush();
    // 描画範囲が動いて別の offset を求めても、要求中の間は飛ばさない
    await app.loadMore('changes', 210);
    await app.loadMore('changes', 400);
    expect(pageCalls()).toBe(before + 1);

    bridge.releaseCall('statusGetPage');
    await first;
    expect(app.changes.entries[200]?.path).toBe('f200.txt');

    // 応答が返った後は次の要求が通る
    await app.loadMore('changes', 400);
    expect(pageCalls()).toBe(before + 2);
    expect(app.changes.entries[400]?.path).toBe('f400.txt');
  });

  it('追加ページの取得が失敗しても、次の要求は通る', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = Array.from({ length: 300 }, (_, i) => entry(`f${String(i).padStart(3, '0')}.txt`));
    });
    bridge.statusPageError = { kind: 'internal', message: 'セッションが見つかりません。' };
    await app.loadMore('changes', 200);
    expect(app.changes.entries[200]).toBeUndefined();

    bridge.statusPageError = null;
    await app.loadMore('changes', 200);
    expect(app.changes.entries[200]?.path).toBe('f200.txt');
  });

  it('全件が読めているときは、消えたファイルの選択を外す', async () => {
    const { app, bridge } = await boot((b) => {
      b.changes = [entry('a.txt'), entry('b.txt')];
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });

    // 外部（ターミナル）で a.txt の変更が無くなった
    bridge.changes = [entry('b.txt')];
    await app.refresh('full');

    expect(app.selected).toBeNull();
    expect(app.diff).toBeNull();
  });

  it('diff の取得失敗は「差分はありません」と区別できる形で持つ', async () => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt')];
    const app = await load({
      ...bridge.build(),
      diffGet: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: '差分を取得できませんでした' },
        }),
    });

    await app.select({ path: 'a.txt', side: 'unstaged' });

    expect(app.diff).toBeNull();
    expect(app.diffError?.message).toBe('差分を取得できませんでした');
    expect(app.errorLog.map((e) => e.message)).toContain('差分を取得できませんでした');
  });

  it('選択が外れると diff の失敗表示も消える', async () => {
    const bridge = new FakeBridge();
    bridge.changes = [entry('a.txt')];
    const app = await load({
      ...bridge.build(),
      diffGet: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: '差分を取得できませんでした' },
        }),
    });
    await app.select({ path: 'a.txt', side: 'unstaged' });
    expect(app.diffError).not.toBeNull();

    await app.stage({ kind: 'filtered', filter: { group: 'changes' } });

    expect(app.selected).toBeNull();
    expect(app.diffError).toBeNull();
  });
});
