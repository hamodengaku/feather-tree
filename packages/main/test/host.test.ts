import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONFIRM_CHANNEL, channelOf, listEndpoints } from '@feathertree/base-contract';
import { contract } from '@feathertree/ipc';
import { commitAll, createRepo, runGit, type TestRepo } from '@feathertree/testkit';
import { confirmed, createTestHost, failure, unwrap, type TestHost } from './testHost.js';

/*
 * main の窓口そのものの約束（docs/08-refactor-plan.md 4.3）。
 *
 * 個々の機能の中身は機能ごとのテストが見る。ここで見るのは、**どの呼び出しにも同じように掛かるもの**:
 * 契約に載っているものが全部つながっていること / 形の合わない入力が git を起動する前に断られること /
 * 確認が合言葉でだけ通ること / タブを閉じたら走行中が止まること。
 */
describe('main の窓口', () => {
  let repo: TestRepo;
  let t: TestHost;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'main-host-tests' });
    await repo.write('a.txt', 'one\n');
    await commitAll(repo, 'init');
    t = createTestHost(repo.dir);
  });

  afterEach(async () => {
    t.host.abortAll();
    await repo.cleanup();
  });

  it('契約に載っている呼び出しは、すべてハンドラにつながっている', () => {
    expect(t.host.dispatcher.missing()).toEqual([]);
    const endpoints = listEndpoints(contract);
    expect(endpoints.length).toBeGreaterThanOrEqual(60);
    // 確認の続きのチャネルを含めて、登録されるチャネルに重複が無い
    const channels = t.host.dispatcher.channels();
    expect(new Set(channels).size).toBe(channels.length);
    expect(channels).toContain(CONFIRM_CHANNEL);
  });

  it('入力がオブジェクトでない・必須の欄が無い呼び出しは、どれも git を起動せずに断る', async () => {
    const before = t.commandLog.size;
    for (const endpoint of listEndpoints(contract)) {
      for (const bad of [null, 'text', 42, [], undefined]) {
        // 入力に欄が 1 つも無い呼び出しは、空のオブジェクト扱いで通るので対象外
        const emptyOk = endpoint.endpoint.input.parse({}, '').ok;
        if (emptyOk && (bad === undefined || bad === null)) continue;
        const result = await t.host.dispatcher.dispatch(endpoint.channel, bad);
        expect(result.ok, `${endpoint.feature}.${endpoint.name} に ${JSON.stringify(bad)}`).toBe(false);
        if (!result.ok && !emptyOk) expect(result.error.kind).toBe('invalid-input');
      }
    }
    expect(t.commandLog.size).toBe(before);
  });

  it('形の合わない欄は、場所つきで断る（値そのものは返さない）', async () => {
    const id = await t.open(repo.dir);
    const result = await t.host.dispatcher.dispatch(channelOf('log', 'commitFiles'), {
      session: id,
      oid: '--upload-pack=secret',
    });
    const error = failure(result as Awaited<ReturnType<typeof t.api.log.commitFiles>>);
    expect(error.kind).toBe('invalid-input');
    expect(error.detail).toContain('oid');
    expect(error.detail).not.toContain('secret');
  });

  it('タブは 2 段階で立つ（1 段目は #1 だけ。2 段目で一覧を取る）', async () => {
    t.pickResult = repo.dir;
    const created = unwrap(await t.api.session.pickAndCreate());
    expect(created).not.toBeNull();
    const id = created?.id ?? '';
    expect(unwrap(await t.api.status.getSummary({ session: id })).hasSnapshot).toBe(false);

    unwrap(await t.api.session.load({ session: id }));
    expect(unwrap(await t.api.status.getSummary({ session: id })).hasSnapshot).toBe(true);
    expect(t.settings.workspace.openRepositories).toHaveLength(1);
  });

  it('知らないタブは no-session、フォルダ選択のキャンセルは null', async () => {
    expect(failure(await t.api.status.getSummary({ session: 'nope' })).kind).toBe('no-session');
    t.pickResult = null;
    expect(unwrap(await t.api.session.pickAndCreate())).toBeNull();
  });

  it('確認が要る操作は、合言葉を使ったときだけ実行される', async () => {
    const id = await t.open(repo.dir);
    await repo.write('a.txt', 'two\n');
    unwrap(await t.api.session.refresh({ session: id, scope: 'status' }));

    // そのまま呼ぶと断られ、作業ツリーは変わらない
    const refused = failure(await t.api.worktree.discard({ session: id, target: { kind: 'all' } }));
    expect(refused.kind).toBe('needs-confirmation');
    expect(refused.confirmation?.action).toBe('discard-changes');
    expect(refused.confirmation?.token).toEqual(expect.any(String));
    expect(await repo.read('a.txt')).toBe('two\n');

    // 入力に confirmed を足しても素通りしない（知らない欄は捨てられる）
    const forged = await t.host.dispatcher.dispatch(channelOf('worktree', 'discard'), {
      session: id,
      target: { kind: 'all' },
      confirmed: true,
    });
    expect(forged.ok).toBe(false);
    expect(await repo.read('a.txt')).toBe('two\n');

    // 合言葉で続きを実行する
    const done = unwrap(await confirmed(t.api, t.api.worktree.discard({ session: id, target: { kind: 'all' } })));
    expect(done.affected).toBe(1);
    expect(await repo.read('a.txt')).toBe('one\n');
  });

  it('合言葉は 1 回しか使えない', async () => {
    const id = await t.open(repo.dir);
    await repo.write('a.txt', 'two\n');
    unwrap(await t.api.session.refresh({ session: id, scope: 'status' }));

    const token = failure(await t.api.worktree.discard({ session: id, target: { kind: 'all' } })).confirmation?.token ?? '';
    unwrap(await t.api.confirm(token));
    await repo.write('a.txt', 'three\n');
    expect((await t.api.confirm(token)).ok).toBe(false);
    expect(await repo.read('a.txt')).toBe('three\n');
  });

  it('確認の要らない操作は、合言葉なしでそのまま通る', async () => {
    const id = await t.open(repo.dir);
    await repo.write('a.txt', 'two\n');
    unwrap(await t.api.session.refresh({ session: id, scope: 'status' }));
    expect(unwrap(await t.api.worktree.stage({ session: id, target: { kind: 'all' } })).affected).toBe(1);
    expect((await runGit(repo.dir, ['diff', '--cached', '--name-only'])).trim()).toBe('a.txt');
  });

  it('リポジトリの外を指すパスは invalid-path で断る', async () => {
    const id = await t.open(repo.dir);
    for (const path of ['../outside.txt', 'C:/Windows/system32/cmd.exe', '/etc/passwd']) {
      const result = await t.api.diff.get({ session: id, path, side: 'unstaged' });
      expect(failure(result).kind, path).toBe('invalid-path');
    }
  });

  it('git が見つからなければ、セッションの要る呼び出しは git-not-found', async () => {
    const noGit = createTestHost(repo.dir, { noGit: true });
    expect(unwrap(await noGit.api.session.list())).toEqual({ sessions: [], activeId: null });
    expect(unwrap(await noGit.api.app.getEnvironment()).gitPath).toBeNull();
    expect(failure(await noGit.api.status.getSummary({ session: 'x' })).kind).toBe('git-not-found');
  });

  /*
   * 断面の世代（docs/08-refactor-plan.md 4.4）。状態を変えうる呼び出しの結果に載り、同じものが通知でも届く。
   * renderer は世代を見て、自分が出している断面だけを読み直す。
   */
  describe('断面の世代', () => {
    it('操作の結果に世代が載り、同じ世代の通知が 1 回だけ届く', async () => {
      await repo.write('a.txt', 'v1');
      const session = await t.open(repo.dir);
      const before = unwrap(await t.api.session.refresh({ session, scope: 'status' })).revs;
      t.events.length = 0;

      const result = unwrap(await t.api.worktree.stage({ session, target: { kind: 'all' } }));

      expect(result.revs.status).toBe(before.status + 1);
      const changed = t.events.filter((e) => e.name === 'sessionChanged');
      expect(changed).toHaveLength(1);
      expect(changed[0]?.payload).toMatchObject({ sessionId: session, revs: result.revs });
      // 一覧の応答の世代番号は、status の世代そのもの
      expect(unwrap(await t.api.status.getSummary({ session })).seq).toBe(result.revs.status);
    });

    it('手動の更新（full）は status と一覧を 1 つの仕事として取り直し、通知は 1 回', async () => {
      const session = await t.open(repo.dir);
      t.events.length = 0;

      const state = unwrap(await t.api.session.refresh({ session, scope: 'full' }));

      const changed = t.events.filter((e) => e.name === 'sessionChanged');
      expect(changed).toHaveLength(1);
      expect(changed[0]?.payload).toMatchObject({ revs: state.revs });
      expect([...(changed[0]?.payload as { changed: string[] }).changed].sort()).toEqual(['branches', 'status', 'worktree']);
    });

    it('読むだけの呼び出しでは世代が進まず、通知も出ない', async () => {
      await repo.write('a.txt', 'v1');
      const session = await t.open(repo.dir);
      t.events.length = 0;

      unwrap(await t.api.status.getPage({ session, offset: 0, limit: 10 }));
      unwrap(await t.api.diff.get({ session, path: 'a.txt', side: 'unstaged' }));
      unwrap(await t.api.branch.list({ session }));

      expect(t.events.filter((e) => e.name === 'sessionChanged')).toHaveLength(0);
    });
  });

  /*
   * 設定の区分（docs/08-refactor-plan.md 4.9）。好みとレイアウトは別の口で、互いの項目を受け付けない。
   */
  describe('設定の区分', () => {
    it('好みは項目単位で書き換わり、載せていない項目は変わらない', async () => {
      const before = unwrap(await t.api.settings.get());
      const after = unwrap(await t.api.settings.update({ patch: { noRenames: true } }));
      expect(after.preferences).toEqual({ ...before.preferences, noRenames: true });
      expect(t.settings.preferences.noRenames).toBe(true);
    });

    it('レイアウトは renderer のもの。main は表の範囲に収めて保存するだけで、好みには触らない', async () => {
      const preferences = t.settings.preferences;
      const layout = unwrap(await t.api.layout.update({ patch: { stagedHeight: 99999, viewMode: 'log' } }));
      expect(layout.stagedHeight).toBe(4000);
      expect(layout.viewMode).toBe('log');
      expect(unwrap(await t.api.layout.get())).toEqual(layout);
      expect(t.settings.preferences).toBe(preferences);
      // 好みの項目は、レイアウトの口では受け付けない
      expect(failure(await t.api.layout.update({ patch: { theme: 'classic-dark' } })).kind).toBe('invalid-input');
    });

    it('ブランチペインの展開は、リポジトリごとに覚える', async () => {
      const session = await t.open(repo.dir);
      const saved = unwrap(await t.api.settings.setBranchExpanded({ session, expanded: ['local:feature'] }));
      expect(saved).toEqual({ sshKeyPath: null, branchExpanded: ['local:feature'] });
      expect(unwrap(await t.api.settings.repository({ session }))).toEqual(saved);
    });
  });
});
