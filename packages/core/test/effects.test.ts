import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { GIT_PATH, commitAll, createRepo, deferred, logLabel, type TestRepo } from '@feathertree/testkit';
import {
  CommandLog,
  DEFAULT_SETTINGS,
  OPERATION_EFFECTS,
  SLICES,
  SessionManager,
  SessionOperations,
  type RepositorySession,
  type SessionChange,
} from '../src/index.js';

/*
 * セッションの断面・効果表・直列の列（docs/08-refactor-plan.md 4.4、R4 の DoD）。
 *
 * 個々の操作が「どの git を打つか」は operations.test.ts などが見ている。ここで見るのは仕組みのほう:
 *   - 操作の後始末が効果表どおりであること（成功と失敗で分かれる）
 *   - 変化の通知が、仕事 1 つにつき 1 回であること
 *   - 書き込みと更新が重なっても、古い status が新しいものを上書きしないこと
 *   - 作業ツリーへ書いたら、中身を読んで作ったものが作り直されること
 */
describe('セッションの断面と効果表', () => {
  let repo: TestRepo;
  let dir: string;
  let commandLog: CommandLog;
  let manager: SessionManager;
  let session: RepositorySession;
  let ops: SessionOperations;
  let changes: SessionChange[];

  /** 直近に増えた実行ログの見出し（古い順）。 */
  const labelsSince = (before: number): string[] =>
    commandLog
      .recent(50)
      .slice(0, commandLog.size - before)
      .reverse()
      .map((e) => logLabel(e)[0] ?? '');

  beforeEach(async () => {
    repo = await createRepo({ suite: 'core-effects-tests' });
    dir = repo.dir;
    await repo.write('a.txt', 'a\n');
    await commitAll(repo, 'init');

    commandLog = new CommandLog();
    manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(dir, '.ft-tmp'),
      commandLog,
      settings: () => DEFAULT_SETTINGS,
    });
    session = await manager.open(dir);
    ops = new SessionOperations(session);
    changes = [];
    session.onChange((change) => changes.push(change));
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('効果表の断面の名前は、すべて定義済みの断面である', () => {
    for (const [name, effect] of Object.entries(OPERATION_EFFECTS)) {
      for (const slice of [...effect.onSuccess, ...effect.onFailure]) {
        expect(SLICES, name).toContain(slice);
      }
    }
  });

  it('読み込み（#2 → #3 → #4）で、中身を持つ断面の世代が 1 つずつ進む', () => {
    expect(session.revisions).toEqual({ status: 1, branches: 1, remotes: 1, stashes: 0, log: 0, worktree: 1 });
  });

  it('操作の後始末は効果表どおりで、変化の通知は 1 回だけ', async () => {
    await repo.write('a.txt', 'changed\n');
    await session.refreshStatus();
    changes.length = 0;
    const before = session.revisions;
    const logBefore = commandLog.size;

    const outcome = await ops.stage({ kind: 'all' });

    // stage の効果は status だけ（作業ツリーの世代は status と一緒に進む）
    expect(labelsSince(logBefore)).toEqual(['add', 'status']);
    expect(outcome.revs).toEqual({ ...before, status: before.status + 1, worktree: before.worktree + 1 });
    expect(changes).toHaveLength(1);
    expect([...(changes[0]?.changed ?? [])].sort()).toEqual(['status', 'worktree']);
    expect(changes[0]?.revs).toEqual(outcome.revs);
  });

  it('コミットは status → 一覧の順に取り直し、履歴は世代だけを進める（#10 → #2 → #3）', async () => {
    await repo.write('a.txt', 'changed\n');
    await session.refreshStatus();
    await ops.stage({ kind: 'all' });
    changes.length = 0;
    const before = session.revisions;
    const logBefore = commandLog.size;

    const outcome = await ops.commit('second');

    expect(labelsSince(logBefore)).toEqual(['commit', 'status', 'for-each-ref']);
    expect(outcome.oid).toBe(session.snapshot?.head.oid);
    expect(outcome.revs.branches).toBe(before.branches + 1);
    expect(outcome.revs.log).toBe(before.log + 1);
    // 途中で取り直した status を、終わりにもう一度は取り直さない
    expect(outcome.revs.status).toBe(before.status + 1);
    expect(changes).toHaveLength(1);
  });

  it('失敗したときは onFailure の断面だけを片付け、元の失敗をそのまま返す', async () => {
    // 競合するマージ: 両方のブランチで同じ行を変える
    await repo.run('switch', '-c', 'topic');
    await repo.write('a.txt', 'topic\n');
    await commitAll(repo, 'topic');
    await repo.run('switch', 'main');
    await repo.write('a.txt', 'main\n');
    await commitAll(repo, 'main');
    await session.refresh(['status', 'branches']);
    changes.length = 0;
    const before = session.revisions;
    const logBefore = commandLog.size;

    await expect(ops.mergeBranch('topic')).rejects.toThrow();

    // 競合は作業ツリーを変えたまま失敗する。status は取り直すが、一覧は取り直さない
    expect(labelsSince(logBefore)).toEqual(['merge', 'status']);
    expect(session.revisions.status).toBe(before.status + 1);
    expect(session.revisions.branches).toBe(before.branches);
    expect(session.getStatusSummary().counts.unmerged).toBe(1);
    expect(changes).toHaveLength(1);
  });

  it('対象が 0 件の破棄は、git を 1 度も打たず、世代も進めない', async () => {
    changes.length = 0;
    const before = session.revisions;
    const logBefore = commandLog.size;

    const outcome = await ops.discard({ kind: 'all' });

    expect(outcome.affected).toBe(0);
    expect(commandLog.size).toBe(logBefore);
    expect(outcome.revs).toEqual(before);
    expect(changes).toHaveLength(0);
  });

  it('操作は頼んだ順に 1 つずつ走る（後から頼んだ操作が、前の操作の途中に割り込まない）', async () => {
    await repo.write('a.txt', 'one\n');
    await repo.write('b.txt', 'two\n');
    await session.refreshStatus();
    const logBefore = commandLog.size;

    // 待たずに 2 つ頼む
    const first = ops.stage({ kind: 'paths', paths: ['a.txt'] });
    const second = ops.stage({ kind: 'paths', paths: ['b.txt'] });
    await Promise.all([first, second]);

    // 1 つ目の「add → status」が終わってから、2 つ目の「add → status」が始まる
    expect(labelsSince(logBefore)).toEqual(['add', 'status', 'add', 'status']);
    expect(session.getStatusSummary().counts.staged).toBe(2);
  });

  it('更新（ウィンドウ復帰）と操作が重なっても、古い status が新しいものを上書きしない', async () => {
    await repo.write('a.txt', 'changed\n');
    await session.refreshStatus();

    // 操作と更新を、待たずに続けて頼む。更新は操作の後ろに並ぶ
    const staging = ops.stage({ kind: 'all' });
    const refreshing = manager.requestStatusRefresh(session.id);
    await Promise.all([staging, refreshing]);

    // どちらが後に終わっても、残るのは「ステージした後」の状態
    expect(session.getStatusSummary().counts.staged).toBe(1);
    expect(session.getStatusSummary().counts.unstaged).toBe(0);
  });

  it('通知先が投げても、操作は失敗にならない', async () => {
    session.onChange(() => {
      throw new Error('通知先の不具合');
    });
    await repo.write('a.txt', 'changed\n');
    await expect(session.refreshStatus()).resolves.toBeUndefined();
  });

  it('列の途中で失敗しても、後ろに並んだ仕事は実行される', async () => {
    const gate = deferred<void>();
    const failing = session.execute('stage', async () => {
      await gate.promise;
      throw new Error('boom');
    });
    const following = session.refresh(['status']);
    gate.resolve();

    await expect(failing).rejects.toThrow('boom');
    await expect(following).resolves.toMatchObject({ status: 2 });
  });
});
