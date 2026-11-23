import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, logLabel, removeDir, runGit, tempDirFor, type TestRepo } from '@feathertree/testkit';
import { sshKeyFor, type GitVersionCheck } from '@feathertree/core';
import type { CloneProgressEvent, CommandLogEntryDto, OperationTargetDto, Result } from '@feathertree/ipc';
import { confirmed, createTestHost, failure, unwrap, type TestHost } from './testHost.js';

/** 最低要求ぴったり。 */
const GIT_2_25: GitVersionCheck = {
  version: { raw: 'git version 2.25.0', major: 2, minor: 25, patch: 0 },
  supported: true,
  warning: null,
};

/*
 * 絶対パスかどうかの判定は実行している OS の規則に従うので、素材のパスは OS に合わせる
 * （Windows 以外でドライブレター付きのパスを使うと、リポジトリ配下の相対パス扱いになる）。
 */
const WIN = process.platform === 'win32';
const OUTSIDE_ABSOLUTE = WIN ? 'C:/Windows/system32/cmd.exe' : '/etc/passwd';
const KEYS = WIN ? 'C:\\keys\\' : '/keys/';
const OTHER_REPO = WIN ? 'D:\\other' : '/other';

/**
 * UI が実際に通る経路（main の窓口）を、Electron を起動せずに実リポジトリで検証する。
 * 下回り（ipcMain）は窓口へ繋ぐだけなので、契約どおりの橋（`t.api`）を通れば縦の流れが通る。
 */
describe('main の窓口 (UI が通る経路の統合テスト)', () => {
  let repo: TestRepo;
  let dir: string;
  let t: TestHost;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'main-service-tests' });
    dir = repo.dir;
    // 作者の表示を検証しているので、元の値に戻す
    await repo.run('config', 'user.name', 'T');
    await repo.run('config', 'user.email', 't@example.invalid');
    t = createTestHost(dir);
  });

  afterEach(async () => {
    t.host.abortAll();
    await repo.cleanup();
  });

  async function write(rel: string, content: string): Promise<void> {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }

  async function openDemo(): Promise<string> {
    await write('README.md', 'v1');
    await write('Assets/config.json', 'base');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('README.md', 'v2');
    await write('Assets/config.json', 'changed');
    await write('新規ファイル.txt', 'untracked');
    return t.open(dir);
  }

  // よく使う呼び出しの短縮（成功を前提にするもの）
  const summary = async (id: string) => unwrap(await t.api.status.getSummary({ session: id }));
  const page = async (id: string, req: { offset: number; limit: number; filter?: { group?: 'staged' | 'changes' | 'all' } }) =>
    unwrap(await t.api.status.getPage({ session: id, ...req }));
  const sessions = async () => unwrap(await t.api.session.list()).sessions;
  const branches = async (id: string) => unwrap(await t.api.branch.list({ session: id }));
  const recent = async (limit: number): Promise<readonly CommandLogEntryDto[]> =>
    unwrap(await t.api.diagnostics.commandLog({ limit }));
  const stage = async (id: string, target: OperationTargetDto) => unwrap(await t.api.worktree.stage({ session: id, target }));
  const commit = async (id: string, message: string) =>
    unwrap(await t.api.worktree.commit({ session: id, message, amend: false }));
  const refresh = async (id: string, scope: 'status' | 'full') => unwrap(await t.api.session.refresh({ session: id, scope }));
  const switchTo = async (id: string, name: string) => unwrap(await t.api.branch.switch({ session: id, name }));
  const createBranch = async (id: string, name: string, startPoint: string) =>
    unwrap(await t.api.branch.create({ session: id, name, startPoint }));
  /** クローンの進捗の通知（古い順）。 */
  const progress = (): CloneProgressEvent[] =>
    t.events.filter((e) => e.name === 'cloneProgress').map((e) => e.payload as CloneProgressEvent);
  const kindOf = (result: Result<unknown>): string => failure(result).kind;

  it('フォルダ選択でタブが立つ。一覧の取得はこの時点ではまだ行わない', async () => {
    const opened = unwrap(await t.api.session.pickAndCreate());
    expect(opened).not.toBeNull();
    expect(opened?.displayName.length).toBeGreaterThan(0);
    expect(await sessions()).toHaveLength(1);
    // 開いたリポジトリが設定に残る（次回起動で復元される）
    expect(t.settings.workspace.openRepositories).toHaveLength(1);

    /*
     * タブは立っているが中身はまだ無い。renderer はこの状態のタブを先に見せ、
     * 続く session.load の間だけ回転印を出す（決定 26 / コマンドバー）。
     */
    expect((await summary(opened?.id ?? '')).hasSnapshot).toBe(false);
  });

  it('session.load で一覧が入る。二度目は git を実行しない', async () => {
    const opened = unwrap(await t.api.session.pickAndCreate());
    const id = opened?.id ?? '';

    unwrap(await t.api.session.load({ session: id }));
    expect((await summary(id)).hasSnapshot).toBe(true);

    const before = t.commandLog.size;
    unwrap(await t.api.session.load({ session: id }));
    expect(t.commandLog.size).toBe(before);
  });

  it('選択がキャンセルされたら null を返す', async () => {
    t.pickResult = null;
    expect(unwrap(await t.api.session.pickAndCreate())).toBeNull();
    expect(await sessions()).toHaveLength(0);
  });

  /*
   * クローン（対応表 #37 → #1）。クローン元はテスト用リポジトリそのもの（ネットワーク不要）。
   * 保存先は dir の中に作るので、後始末は dir ごと消える。
   */
  describe('クローン', () => {
    async function prepare(): Promise<string> {
      await write('README.md', 'v1');
      await runGit(dir, ['add', '-A']);
      await runGit(dir, ['commit', '-m', 'init']);
      const parentDir = join(dir, 'clones');
      await mkdir(parentDir, { recursive: true });
      return parentDir;
    }

    it('クローンするとタブが立ち、設定に残り、段階表の進捗が送られる', async () => {
      const parentDir = await prepare();

      const outcome = unwrap(await t.api.clone.run({ url: dir, parentDir, name: 'copy', mode: 'normal' }));

      expect(outcome.result).toBe('succeeded');
      const opened = outcome.session;
      expect(opened?.displayName).toBe('copy');
      expect(resolve(opened?.root ?? '')).toBe(resolve(parentDir, 'copy'));
      expect(t.settings.workspace.openRepositories.map((r) => resolve(r))).toContain(resolve(parentDir, 'copy'));
      // 一覧はまだ取らない（2 段目は session.load）
      expect((await summary(opened?.id ?? '')).hasSnapshot).toBe(false);

      expect(progress().length).toBeGreaterThan(0);
      expect(progress().every((e) => e.opId.startsWith('clone:') && e.stages.length === 7)).toBe(true);
      expect(outcome.stages).toHaveLength(7);
      expect(t.commandLog.recent(20).some((e) => logLabel(e)[0] === 'clone' && e.exitCode === 0)).toBe(true);
    });

    it('実行中に二重には走らせず、中止すると残りの手順を止めてタブは立てる', async () => {
      const parentDir = await prepare();
      t.onEvent = (name, payload) => {
        // LFS の確認が始まったら中止する（クローン自体は済んでいる）
        if (name !== 'cloneProgress') return;
        const event = payload as CloneProgressEvent;
        if (event.stages.some((s) => s.id === 'lfs-check' && s.state === 'running')) void t.api.clone.cancel();
      };

      const first = t.api.clone.run({ url: pathToFileURL(dir).href, parentDir, name: 'big', mode: 'large' });
      expect(kindOf(await t.api.clone.run({ url: dir, parentDir, name: 'other', mode: 'normal' }))).toBe('internal');

      const outcome = unwrap(await first);
      expect(outcome.result).toBe('partial');
      expect(outcome.cancelled).toBe(true);
      expect(outcome.session).not.toBeNull();
      expect(outcome.followUps).toContain('git fetch --unshallow');

      // 終わった後の中止は何もしない。次のクローンは走れる
      expect(unwrap(await t.api.clone.cancel())).toBeNull();
      const next = unwrap(await t.api.clone.run({ url: dir, parentDir, name: 'other', mode: 'normal' }));
      expect(next.result).toBe('succeeded');
    });

    it('保存先の選択はフォルダ選択をそのまま返す（git は動かない）', async () => {
      t.pickResult = 'D:/somewhere';
      const before = t.commandLog.size;
      expect(unwrap(await t.api.clone.pickDirectory())).toBe('D:/somewhere');
      expect(t.commandLog.size).toBe(before);
    });

    it('renderer の入力を検証し、git を動かさずに拒否する', async () => {
      const parentDir = await prepare();
      const base = { url: dir, parentDir, name: 'copy', mode: 'normal' as const };
      const bad = [
        { ...base, url: '   ' },
        { ...base, url: '--upload-pack=evil' },
        { ...base, url: dir + '\nx' },
        { ...base, name: '' },
        { ...base, name: 'a/b' },
        { ...base, name: 'a\\b' },
        { ...base, name: '..' },
        { ...base, name: 'trailing.' },
        { ...base, parentDir: 'relative/dir' },
        { ...base, parentDir: join(dir, 'missing') },
      ];

      const before = t.commandLog.size;
      for (const req of bad) {
        expect(kindOf(await t.api.clone.run(req)), JSON.stringify(req)).toBe('internal');
      }
      expect(t.commandLog.size).toBe(before);
      expect(await sessions()).toHaveLength(0);
    });

    it('空でない既存フォルダへのクローンは失敗の結果（ヒント付き）で返り、タブは立たない', async () => {
      const parentDir = await prepare();
      await mkdir(join(parentDir, 'occupied'), { recursive: true });
      await writeFile(join(parentDir, 'occupied', 'keep.txt'), 'x', 'utf8');

      const outcome = unwrap(await t.api.clone.run({ url: dir, parentDir, name: 'occupied', mode: 'normal' }));
      expect(outcome.result).toBe('failed');
      expect(outcome.session).toBeNull();
      expect(outcome.hints[0]?.id).toBe('destination-exists');
      expect(outcome.log).toContain('$ git clone');
      expect(await sessions()).toHaveLength(0);
      expect(t.commandLog.recent(20).some((e) => logLabel(e)[0] === 'clone' && e.exitCode !== 0)).toBe(true);
    });
  });

  it('変更一覧をグループごとにページングで取得できる', async () => {
    const id = await openDemo();

    const s = await summary(id);
    expect(s.hasSnapshot).toBe(true);
    expect(s.head?.branch).toBe('main');
    expect(s.counts.unstaged).toBe(2);
    expect(s.counts.untracked).toBe(1);

    const changes = await page(id, { offset: 0, limit: 50, filter: { group: 'changes' } });
    expect(changes.filteredTotal).toBe(3);
    expect(changes.entries.map((e) => e.path).sort()).toEqual(['Assets/config.json', 'README.md', '新規ファイル.txt']);
  });

  it('変更 → ステージ → コミットが完結する（Phase 5 の DoD）', async () => {
    const id = await openDemo();

    // 1. すべてステージ（範囲指定でパス配列を送らない）
    const staged = await stage(id, { kind: 'filtered', filter: { group: 'changes' } });
    expect(staged.affected).toBe(3);
    expect((await summary(id)).counts.staged).toBe(3);

    // 2. 1 件だけステージから戻す
    unwrap(await t.api.worktree.unstage({ session: id, target: { kind: 'paths', paths: ['README.md'] } }));
    expect((await summary(id)).counts.staged).toBe(2);

    // 3. 差分を確認できる
    const diff = unwrap(await t.api.diff.get({ session: id, path: 'README.md', side: 'unstaged' }));
    expect(diff?.hunks.length).toBeGreaterThan(0);

    // 4. コミットする
    const result = await commit(id, '日本語のコミット\n\n本文');
    expect(result.oid).toMatch(/^[0-9a-f]{40}$/);

    // 5. 履歴に現れる
    const log = unwrap(await t.api.log.getPage({ session: id, skip: 0 }));
    expect(log[0]?.subject).toBe('日本語のコミット');

    /*
     * 6. ブランチ一覧の件名も新しくなっている
     *    （対応表の例外「コミット後の反映: #10 → #2 → #3」）。
     *    #3 を取り直さないと、リポジトリタブに 1 つ前の件名が残る。
     *    #2 は件名を持たないので、ここが唯一の出所。
     */
    const head = (await branches(id)).find((b) => b.isHead);
    expect(head?.subject).toBe('日本語のコミット');

    // 6. 残りは未ステージのまま
    const after = await summary(id);
    expect(after.counts.staged).toBe(0);
    expect(after.counts.unstaged).toBe(1);
  });

  it('未確認の破棄は needs-confirmation で拒否される', async () => {
    const id = await openDemo();

    expect(kindOf(await t.api.worktree.discard({ session: id, target: { kind: 'paths', paths: ['README.md'] } }))).toBe(
      'needs-confirmation',
    );

    // ファイルは変更されていない
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('v2');
  });

  it('確認済みなら破棄が実行される', async () => {
    const id = await openDemo();

    const result = unwrap(
      await confirmed(t.api, t.api.worktree.discard({ session: id, target: { kind: 'paths', paths: ['README.md'] } })),
    );

    expect(result.affected).toBe(1);
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('v1');
  });

  it('未追跡削除も確認が必須で、確認後に削除される', async () => {
    const id = await openDemo();
    const req = { session: id, target: { kind: 'filtered', filter: { group: 'untracked' } } } as const;

    expect(kindOf(await t.api.worktree.deleteUntracked(req))).toBe('needs-confirmation');
    await expect(stat(join(dir, '新規ファイル.txt'))).resolves.toBeTruthy();

    unwrap(await confirmed(t.api, t.api.worktree.deleteUntracked(req)));
    await expect(stat(join(dir, '新規ファイル.txt'))).rejects.toThrow();
  });

  it('amend は確認が必須', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, '最初');
    await write('README.md', 'v3');
    await stage(id, { kind: 'all' });

    expect(kindOf(await t.api.worktree.commit({ session: id, message: '修正', amend: true }))).toBe('needs-confirmation');

    unwrap(await confirmed(t.api, t.api.worktree.commit({ session: id, message: '修正後', amend: true })));
    const log = unwrap(await t.api.log.getPage({ session: id, skip: 0 }));
    // openDemo() の init コミット + amend 後の 1 件
    expect(log).toHaveLength(2);
    expect(log[0]?.subject).toBe('修正後');
  });

  it('空のコミットメッセージを拒否する', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    expect(kindOf(await t.api.worktree.commit({ session: id, message: '   ', amend: false }))).toBe('internal');
  });

  it('ブランチを切り替えると HEAD と status が更新される（対応表 #12 → #2）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await runGit(dir, ['branch', 'feature']);
    // main は自分が知っているブランチ一覧としか照合しない（3-B）。
    // git を直接叩いて作った 'feature' を main に見せるには一度取り直す。
    await refresh(id, 'full');

    const result = await switchTo(id, 'feature');

    expect((await summary(id)).head?.branch).toBe('feature');
    expect((await summary(id)).seq).toBe(result.revs.status);
  });

  it('リモートブランチのダブルクリックはローカルへ取り出して切り替える（対応表 #47 → #2 → #3）', async () => {
    const remoteDir = tempDirFor('main-service-tests');
    await mkdir(remoteDir, { recursive: true });
    await runGit(remoteDir, ['init', '--initial-branch=main']);
    await runGit(remoteDir, ['config', 'user.name', 'T']);
    await runGit(remoteDir, ['config', 'user.email', 't@example.invalid']);
    await writeFile(join(remoteDir, 'u.txt'), 'x', 'utf8');
    await runGit(remoteDir, ['add', '-A']);
    await runGit(remoteDir, ['commit', '-m', 'upstream init']);
    await runGit(remoteDir, ['switch', '-c', 'feature/x']);
    await runGit(remoteDir, ['switch', 'main']);

    try {
      const id = await openDemo();
      await stage(id, { kind: 'all' });
      await commit(id, 'init');
      await runGit(dir, ['remote', 'add', 'origin', remoteDir]);
      await runGit(dir, ['fetch', 'origin']);
      const before = await refresh(id, 'full');

      // renderer は一覧に出ている名前そのまま（リモート名つき）を渡す
      const result = await switchTo(id, 'origin/feature/x');

      // ローカルの追跡ブランチが新しくできるので、ブランチ一覧の世代が進む
      expect(result.revs.branches).toBeGreaterThan(before.revs.branches);
      expect((await summary(id)).head?.branch).toBe('feature/x');
      // 一覧も取り直しているので、full refresh 抜きで新しいローカル枝が見える
      const local = (await branches(id)).find((b) => !b.isRemote && b.shortName === 'feature/x');
      expect(local?.upstream).toBe('origin/feature/x');

      // 同じ行をもう一度叩くと、今度は既存のローカル枝への切替（#12）になる
      const back = await switchTo(id, 'main');
      const again = await switchTo(id, 'origin/feature/x');
      // 一覧は変わらないので、世代は進まない（renderer はブランチペインを読み直さない）
      expect(again.revs.branches).toBe(back.revs.branches);
      expect((await summary(id)).head?.branch).toBe('feature/x');
    } finally {
      await removeDir(remoteDir);
    }
  });

  it('リモート名を落とした名前は受け付けない（renderer が送る名前は一覧の名前そのまま、3-B）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    expect(kindOf(await t.api.branch.switch({ session: id, name: 'feature/x' }))).toBe('internal');
  });

  it('未コミットの変更が上書きされる切替は失敗する', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await runGit(dir, ['branch', 'feature']);
    await runGit(dir, ['switch', 'feature']);
    await write('README.md', 'feature v1');
    await runGit(dir, ['commit', '-am', 'feature change']);
    await runGit(dir, ['switch', 'main']);
    await write('README.md', 'uncommitted');
    await refresh(id, 'full');

    // git の失敗（GitCommandError）は git-failed で返る
    expect(kindOf(await t.api.branch.switch({ session: id, name: 'feature' }))).toBe('git-failed');
  });

  it('知らないブランチ名への切替は拒否する（renderer の値を鵜呑みにしない、3-B）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    expect(kindOf(await t.api.branch.switch({ session: id, name: 'どこにもない' }))).toBe('internal');
  });

  it('先頭が - のブランチ名は切替・作成・マージのいずれも拒否する（3-A / 3-B の argv インジェクション対策）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    expect(kindOf(await t.api.branch.switch({ session: id, name: '-feature' }))).toBe('internal');
    expect(kindOf(await t.api.branch.create({ session: id, name: '-feature', startPoint: 'main' }))).toBe('internal');
    expect(kindOf(await t.api.branch.create({ session: id, name: 'feature', startPoint: '-main' }))).toBe('internal');
    expect(kindOf(await confirmed(t.api, t.api.branch.merge({ session: id, name: '-feature' })))).toBe('internal');
  });

  it('先頭が - のリモート名・ブランチ名でのフェッチ・プッシュは拒否する（3-A）', async () => {
    await runGit(dir, ['remote', 'add', 'origin', 'D:/nowhere.git']);
    const id = await openDemo();

    expect(kindOf(await t.api.remote.fetch({ session: id, remote: '-origin' }))).toBe('internal');
    expect(kindOf(await t.api.remote.push({ session: id, remote: 'origin', branch: '-main', setUpstream: false }))).toBe(
      'internal',
    );
  });

  it('ブランチを作成すると起点から分岐して切り替わり、ブランチ一覧にも即座に現れる（対応表 #14 → #2 → #3、push はしない）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    const result = await createBranch(id, 'obana/topic', 'main');

    expect((await summary(id)).head?.branch).toBe('obana/topic');
    expect((await summary(id)).seq).toBe(result.revs.status);
    /*
     * **作成した直後にブランチ一覧へ現れること。**（2026-09-19 改定）
     * 作ったブランチは #3 の結果にしか現れないので、#2 だけを取り直す従来の設計では
     * ブランチペインに出ないまま、現在ブランチの印だけがどこにも付かない状態になっていた。
     * ここで branch.list が新しい枝を返すのは、session.refresh を挟まずに #3 を済ませているため。
     * 対応表の例外「ブランチ作成（作成して切替）後の反映: #14 → #2 → #3」。
     */
    const list = await branches(id);
    const feature = list.find((b) => b.shortName === 'obana/topic');
    expect(feature).toBeDefined();
    expect(feature?.isHead).toBe(true);
    expect(feature?.oid).toBe(list.find((b) => b.shortName === 'main')?.oid);

    // push していない: commandLog に push が一切記録されていない
    expect((await recent(500)).some((e) => logLabel(e)[0] === 'push')).toBe(false);
  });

  it('マージは確認が必須で、確認後に取り込まれる（対応表 #35 → #2 → #3）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await createBranch(id, 'topic', 'main');
    await write('topic.txt', 'from topic');
    await refresh(id, 'status');
    await stage(id, { kind: 'all' });
    await commit(id, 'topic work');
    await switchTo(id, 'main');

    expect(kindOf(await t.api.branch.merge({ session: id, name: 'topic' }))).toBe('needs-confirmation');

    const result = unwrap(await confirmed(t.api, t.api.branch.merge({ session: id, name: 'topic' })));

    expect((await summary(id)).seq).toBe(result.revs.status);
    // fast-forward で main が topic に追いつく。
    // 切替・作成と違い、マージはブランチ一覧も取り直すので full refresh 抜きで新しい oid が見える
    const list = await branches(id);
    expect(list.find((b) => b.shortName === 'main')?.oid).toBe(list.find((b) => b.shortName === 'topic')?.oid);
  });

  it('ブランチ削除: マージ済みは確認なしで消え、一覧も取り直す（対応表 #16 → #3）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await createBranch(id, 'done', 'main');
    await switchTo(id, 'main');
    const before = (await recent(500)).length;

    unwrap(await t.api.branch.delete({ session: id, name: 'done' }));

    expect((await branches(id)).some((b) => b.shortName === 'done')).toBe(false);
    // 作業ツリーは動かないので status は打たない
    const all = await recent(500);
    const added = all.slice(0, all.length - before);
    expect(added.map((e) => logLabel(e)[0]).sort()).toEqual(['branch', 'for-each-ref']);
  });

  it('ブランチ削除: 未マージは確認を求め、確認後に -D で消える', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await createBranch(id, 'wip', 'main');
    await write('wip.txt', 'work');
    await refresh(id, 'status');
    await stage(id, { kind: 'all' });
    await commit(id, 'wip');
    await switchTo(id, 'main');

    expect(failure(await t.api.branch.delete({ session: id, name: 'wip' }))).toMatchObject({
      kind: 'needs-confirmation',
      confirmation: { action: 'delete-unmerged-branch' },
    });
    expect((await branches(id)).some((b) => b.shortName === 'wip')).toBe(true);

    unwrap(await confirmed(t.api, t.api.branch.delete({ session: id, name: 'wip' })));
    expect((await branches(id)).some((b) => b.shortName === 'wip')).toBe(false);
  });

  it('ブランチ削除: 現在のブランチ・一覧に無い名前は git を打たずに断る', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    expect(kindOf(await confirmed(t.api, t.api.branch.delete({ session: id, name: 'main' })))).toBe('internal');
    expect(kindOf(await confirmed(t.api, t.api.branch.delete({ session: id, name: 'origin/main' })))).toBe('internal');
    expect((await recent(500)).some((e) => logLabel(e)[0] === 'branch')).toBe(false);
  });

  it('マージが競合したら、競合ファイルを一覧に載せたうえで失敗を返す（対応表 #35 → #2）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await createBranch(id, 'topic', 'main');
    await write('README.md', 'topic side');
    await refresh(id, 'status');
    await stage(id, { kind: 'all' });
    await commit(id, 'topic edit');
    await switchTo(id, 'main');
    await write('README.md', 'main side');
    await refresh(id, 'status');
    await stage(id, { kind: 'all' });
    await commit(id, 'main edit');

    const error = failure(await confirmed(t.api, t.api.branch.merge({ session: id, name: 'topic' })));

    // git の失敗（GitCommandError）は git-failed で返る
    expect(error.kind).toBe('git-failed');
    // 競合の説明は stdout に出る（stderr は空）。写像はそれを detail に残し、renderer 側の文言はこれで決まる
    expect(error.detail).toMatch(/CONFLICT|Automatic merge failed/);
    // 失敗でも status は取り直してあるので、更新ボタン抜きで競合ファイルが見える
    expect((await summary(id)).counts.unmerged).toBe(1);
    const changes = await page(id, { offset: 0, limit: 10, filter: { group: 'changes' } });
    expect(changes.entries.map((e) => e.path)).toEqual(['README.md']);
  });

  it('ファイルを OS 既定のアプリで開く（絶対パスに直して渡す）', async () => {
    const id = await openDemo();

    expect(unwrap(await t.api.shell.openPath({ session: id, path: 'README.md' }))).toBeNull();

    expect(t.opened).toEqual([join(dir, 'README.md')]);
  });

  it('エクスプローラでファイルを選択した状態で開く', async () => {
    const id = await openDemo();

    expect(unwrap(await t.api.shell.showInFolder({ session: id, path: 'README.md' }))).toBeNull();

    expect(t.shownInFolder).toEqual([join(dir, 'README.md')]);
  });

  it('開けなかったら理由つきで失敗する（openPath は throw しない）', async () => {
    const id = await openDemo();
    t.openPathFailure = '関連付けられたアプリがありません';

    expect(failure(await t.api.shell.openPath({ session: id, path: 'README.md' }))).toMatchObject({
      kind: 'not-found',
      detail: '関連付けられたアプリがありません',
    });
  });

  /*
   * 脆弱性診断 §5: 実行されうる拡張子（.exe 等）だけ、main が確認を強制する。
   * 実体パスの検証の後に判定するため、renderer を迂回した呼び出し（合言葉を使わない）でも
   * openPath には到達しない。
   */
  it('実行されうる拡張子は未確認だと needs-confirmation で拒否し、openPath を呼ばない', async () => {
    const id = await openDemo();
    await write('malware.exe', 'dummy');

    expect(kindOf(await t.api.shell.openPath({ session: id, path: 'malware.exe' }))).toBe('needs-confirmation');
    expect(t.opened).toEqual([]);
  });

  it('実行されうる拡張子でも確認済みなら開く', async () => {
    const id = await openDemo();
    await write('malware.exe', 'dummy');

    unwrap(await confirmed(t.api, t.api.shell.openPath({ session: id, path: 'malware.exe' })));

    expect(t.opened).toEqual([join(dir, 'malware.exe')]);
  });

  it('大文字拡張子・複合拡張子（readme.txt.exe）も同じく確認が必須', async () => {
    const id = await openDemo();
    await write('SETUP.EXE', 'dummy');
    await write('readme.txt.exe', 'dummy');

    expect(kindOf(await t.api.shell.openPath({ session: id, path: 'SETUP.EXE' }))).toBe('needs-confirmation');
    expect(kindOf(await t.api.shell.openPath({ session: id, path: 'readme.txt.exe' }))).toBe('needs-confirmation');
    expect(t.opened).toEqual([]);
  });

  it('リポジトリ外のパスは開かない', async () => {
    const id = await openDemo();

    // assertInsideRoot が PathOutsideRootError を投げ、窓口が invalid-path に写す
    expect(kindOf(await t.api.shell.openPath({ session: id, path: '../outside.txt' }))).toBe('invalid-path');
    expect((await t.api.shell.showInFolder({ session: id, path: OUTSIDE_ABSOLUTE })).ok).toBe(false);
    expect(t.opened).toEqual([]);
  });

  /*
   * 診断 Medium 1: ジャンクション（Windows では無権限で作成できる）越しに、文字列上は
   * リポジトリ配下に見えるパスが実体としてリポジトリ外を指せる。shell 系 API の直前でだけ
   * 実体パスを再検証する（assertRealPathInsideRoot）ことを、実際にジャンクションを作って確かめる。
   */
  it('ワークツリー内のジャンクション越しにリポジトリ外を指すパスは開かない', async () => {
    const id = await openDemo();
    const outside = tempDirFor('main-service-tests');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'leak', 'utf8');

    const junctionPath = join(dir, 'link');
    await symlink(outside, junctionPath, 'junction');

    try {
      // PathOutsideRootError は invalid-path に写る
      expect(kindOf(await t.api.shell.openPath({ session: id, path: 'link/secret.txt' }))).toBe('invalid-path');
      expect(kindOf(await t.api.shell.showInFolder({ session: id, path: 'link/secret.txt' }))).toBe('invalid-path');
      expect(t.opened).toEqual([]);
      expect(t.shownInFolder).toEqual([]);
    } finally {
      await removeDir(outside);
    }
  });

  it('マージ対象が空なら拒否する', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    expect(kindOf(await confirmed(t.api, t.api.branch.merge({ session: id, name: '  ' })))).toBe('internal');
  });

  it('新しいブランチ名が空なら拒否する', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');

    expect(kindOf(await t.api.branch.create({ session: id, name: '   ', startPoint: 'main' }))).toBe('internal');
  });

  it('同名のブランチを作成しようとすると失敗する', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });
    await commit(id, 'init');
    await runGit(dir, ['branch', 'feature']);

    // git の失敗（GitCommandError）は git-failed で返る
    expect(kindOf(await t.api.branch.create({ session: id, name: 'feature', startPoint: 'main' }))).toBe('git-failed');
  });

  it('リポジトリ外のパスを拒否する', async () => {
    const id = await openDemo();
    expect((await t.api.worktree.stage({ session: id, target: { kind: 'paths', paths: ['../outside.txt'] } })).ok).toBe(false);
    expect((await t.api.diff.get({ session: id, path: OUTSIDE_ABSOLUTE, side: 'unstaged' })).ok).toBe(false);
  });

  it('存在しないタブを拒否する', async () => {
    expect(kindOf(await t.api.worktree.stage({ session: 'no-such-id', target: { kind: 'all' } }))).toBe('no-session');
  });

  it('ページの件数上限を超える要求を丸める', async () => {
    const id = await openDemo();
    // 契約の上限（10 万件）までは受け付け、main が 1000 件に丸める
    const p = await page(id, { offset: 0, limit: 100_000 });
    expect(p.entries.length).toBeLessThanOrEqual(1000);
    // 契約の上限を超える値は、窓口が形の検査で断る
    expect(kindOf(await t.api.status.getPage({ session: id, offset: 0, limit: 999_999 }))).toBe('invalid-input');
  });

  /*
   * コミット情報（対応表 #42〜#44）。
   *
   * 値の検証は **main が実質の唯一の防壁**（git config の値は位置引数で、
   * fetch / push のような `--` による守りが効かない）。拒否したときに
   * **git を 1 本も起動していない**ことまで確かめる。
   */
  describe('コミット情報 (対応表 #42〜#44)', () => {
    const getIdentity = async (id: string) => unwrap(await t.api.settings.getIdentity({ session: id }));
    const setIdentity = (id: string, name: string | null, email: string | null) =>
      t.api.settings.setIdentity({ session: id, name, email });

    it('ローカルの設定を読む（fixture は local に設定済み）', async () => {
      const id = await openDemo();
      const identity = await getIdentity(id);
      expect(identity.name).toEqual({ value: 'T', scope: 'local' });
      expect(identity.email).toEqual({ value: 't@example.invalid', scope: 'local' });
    });

    it('保存するとローカルに書かれ、読み直すと反映されている', async () => {
      const id = await openDemo();
      expect(unwrap(await setIdentity(id, '新しい名前', 'new@example.invalid'))).toBeNull();

      const identity = await getIdentity(id);
      expect(identity.name).toEqual({ value: '新しい名前', scope: 'local' });
      expect(identity.email).toEqual({ value: 'new@example.invalid', scope: 'local' });
    });

    it('変えるキーだけを送れる（null は変更しない）', async () => {
      const id = await openDemo();
      unwrap(await setIdentity(id, '名前だけ', null));

      const identity = await getIdentity(id);
      expect(identity.name.value).toBe('名前だけ');
      expect(identity.email.value).toBe('t@example.invalid');
    });

    it('前後の空白は落として保存する', async () => {
      const id = await openDemo();
      unwrap(await setIdentity(id, '  詰めた  ', null));
      expect((await getIdentity(id)).name.value).toBe('詰めた');
    });

    it('空・先頭が -・制御文字・長すぎる値は拒否し、git を 1 本も起動しない', async () => {
      const id = await openDemo();

      for (const bad of ['', '   ', '-weird', 'a\nb', 'x'.repeat(256)]) {
        const before = (await recent(500)).length;
        expect((await setIdentity(id, bad, null)).ok, JSON.stringify(bad)).toBe(false);
        expect((await recent(500)).length).toBe(before);
      }

      // 元の値が残っていること
      expect((await getIdentity(id)).name.value).toBe('T');
    });

    it('タブが無ければ no-session（git を動かさない）', async () => {
      expect(kindOf(await t.api.settings.getIdentity({ session: 'no-such-id' }))).toBe('no-session');
      expect(kindOf(await setIdentity('no-such-id', 'x', null))).toBe('no-session');
    });

    it('読み書きが実行ログに残る（透明性の担保）', async () => {
      const id = await openDemo();
      await getIdentity(id);
      unwrap(await setIdentity(id, '記録される', null));

      const args = (await recent(50)).map((e) => logLabel(e).join(' '));
      expect(args).toContain('config user.name');
    });
  });

  describe('設定のパス検証', () => {
    it('絶対パスでない git.exe は拒否する', async () => {
      expect((await t.api.settings.update({ patch: { gitPath: 'git.exe' } })).ok).toBe(false);
    });

    it('null（自動探索に戻す）は通す', async () => {
      expect(unwrap(await t.api.settings.update({ patch: { gitPath: null } }))).toBeDefined();
    });

    it('好みの口は、好みでない項目（リポジトリ別の値・レイアウト）を受け付けない', async () => {
      expect(failure(await t.api.settings.update({ patch: { sshKeyPaths: { [OTHER_REPO]: KEYS + 'id' } } })).kind).toBe('invalid-input');
      expect(failure(await t.api.settings.update({ patch: { stagedHeight: 300 } })).kind).toBe('invalid-input');
      expect(failure(await t.api.settings.update({ patch: { theme: 'rainbow' } })).kind).toBe('invalid-input');
    });

    it('絶対パスでない SSH 鍵は拒否する', async () => {
      const id = await openDemo();
      expect((await t.api.settings.setSshKey({ session: id, keyPath: '.ssh/id_ed25519' })).ok).toBe(false);
    });
  });

  /*
   * SSH 鍵はリポジトリごと（決定 13 の 2026-09-19 改定 2）。
   * 「他のリポジトリの登録を巻き添えにしない」ことがこの機能の肝なので、そこを見る。
   */
  describe('SSH 鍵（リポジトリごと）', () => {
    const setKey = (id: string, keyPath: string | null) => t.api.settings.setSshKey({ session: id, keyPath });

    it('アクティブなタブのリポジトリに登録し、null で消す', async () => {
      const id = await openDemo();
      const root = (await sessions()).find((s) => s.id === id)?.root ?? '';

      const saved = unwrap(await setKey(id, KEYS + 'id_ed25519'));
      expect(saved.sshKeyPath).toBe(KEYS + 'id_ed25519');
      expect(sshKeyFor(t.settings, root)).toBe(KEYS + 'id_ed25519');
      // タブごとの口からも同じ値が読める
      expect(unwrap(await t.api.settings.repository({ session: id })).sshKeyPath).toBe(KEYS + 'id_ed25519');

      const cleared = unwrap(await setKey(id, null));
      expect(cleared.sshKeyPath).toBeNull();
      expect(sshKeyFor(t.settings, root)).toBeNull();
    });

    it('他のリポジトリの登録は触らない', async () => {
      const id = await openDemo();
      // 別のリポジトリの登録が先にあるところへ、このリポジトリの鍵を足す
      await t.store.updateRepository(OTHER_REPO, { sshKeyPath: KEYS + 'other' });

      unwrap(await setKey(id, KEYS + 'mine'));
      expect(sshKeyFor(t.settings, OTHER_REPO)).toBe(KEYS + 'other');

      unwrap(await setKey(id, null));
      expect(sshKeyFor(t.settings, OTHER_REPO)).toBe(KEYS + 'other');
    });

    it('絶対パスでない鍵は拒否し、タブが無ければ no-session', async () => {
      const id = await openDemo();
      expect((await setKey(id, 'id_ed25519')).ok).toBe(false);
      expect(kindOf(await setKey('no-such-id', KEYS + 'a'))).toBe('no-session');
    });

    it('ファイル選択は用途をそのまま deps へ渡す', async () => {
      t.pickFileResult = 'C:/Users/me/.ssh/id_ed25519';
      expect(unwrap(await t.api.settings.pickFile({ kind: 'ssh-private-key' }))).toBe('C:/Users/me/.ssh/id_ed25519');
      t.pickFileResult = null;
      expect(unwrap(await t.api.settings.pickFile({ kind: 'git-executable' }))).toBeNull();
    });
  });

  it('実行ログに操作が記録される（透明性の担保）', async () => {
    const id = await openDemo();
    await stage(id, { kind: 'all' });

    const args = (await recent(50)).map((e) => logLabel(e)[0]);
    expect(args).toContain('add');
    expect(args).toContain('status');
    expect(args).toContain('for-each-ref');
  });

  /*
   * コミット id は一覧照合ができない（main はページングで渡した分しか知らない）ので形で縛る。
   * ここを緩めると、renderer から「rev として解釈される任意の文字列」を git に渡せてしまう。
   * 形の検査は契約のスキーマ（`oid`）が行い、窓口が invalid-input で断る。
   */
  it('コミット id として解釈されうる文字列を拒否する（16 進のみ通す）', async () => {
    const id = await openDemo();
    const before = t.commandLog.size;

    for (const bad of ['HEAD', 'HEAD~3', 'main', '--upload-pack=calc', '..', 'abc', 'g'.repeat(8)]) {
      expect(kindOf(await t.api.log.commitFiles({ session: id, oid: bad })), bad).toBe('invalid-input');
    }
    expect(t.commandLog.size).toBe(before);
  });

  /*
   * コンフリクトの表示と採用。**git を 1 プロセスも起動しない**経路なので、
   * git 自身の検証が効かない。main 側の門（未マージ照合・パス検証・採り方の白名簿）を
   * ここで確かめる。
   */
  describe('コンフリクト (マーカーの表示と採用)', () => {
    /** 1 箇所だけ衝突しているリポジトリを開く。 */
    async function openConflicted(): Promise<string> {
      await write('f.txt', ['a', 'b', 'c'].join('\n') + '\n');
      await runGit(dir, ['add', '-A']);
      await runGit(dir, ['commit', '-m', 'base']);
      await runGit(dir, ['switch', '-c', 'feature']);
      await write('f.txt', ['a', 'THEIRS', 'c'].join('\n') + '\n');
      await runGit(dir, ['commit', '-am', 'theirs']);
      await runGit(dir, ['switch', 'main']);
      await write('f.txt', ['a', 'OURS', 'c'].join('\n') + '\n');
      await runGit(dir, ['commit', '-am', 'ours']);
      // 衝突するので exit != 0。ここでは失敗が期待値
      await runGit(dir, ['merge', 'feature']).catch(() => undefined);
      return t.open(dir);
    }

    const getConflict = (id: string, path: string) => t.api.diff.getConflict({ session: id, path });
    type Section = { index: number; startLine: number; endLine: number; ourCount: number; theirCount: number };
    type Choice = 'ours' | 'theirs' | 'ours-theirs' | 'theirs-ours';
    const resolveConflict = (id: string, path: string, section: Section, choice: Choice) =>
      t.api.diff.resolveConflict({ session: id, path, section, choice });

    it('マーカーの中身を行番号つきで返す（git は動かない）', async () => {
      const id = await openConflicted();
      const before = t.commandLog.size;

      const file = unwrap(await getConflict(id, 'f.txt'));

      expect(file?.malformed).toBe(false);
      expect(file?.sections).toHaveLength(1);
      expect(file?.sections[0]?.ourLabel).toBe('HEAD');
      expect(file?.sections[0]?.theirLabel).toBe('feature');
      // 記録されるのはファイルの読み取りだけ
      const added = t.commandLog.recent(10).slice(0, t.commandLog.size - before);
      expect(added.map((e) => logLabel(e)[0])).toEqual(['read-conflict']);
    });

    it('採用すると作業ツリーが書き換わり、ステージして初めて解決済みになる', async () => {
      const id = await openConflicted();
      const section = unwrap(await getConflict(id, 'f.txt'))?.sections[0];
      if (section === undefined) throw new Error('衝突が取れていない');

      const result = unwrap(
        await resolveConflict(
          id,
          'f.txt',
          {
            index: section.index,
            startLine: section.startLine,
            endLine: section.endLine,
            ourCount: section.ourCount,
            theirCount: section.theirCount,
          },
          'ours-theirs',
        ),
      );

      expect(result.remaining).toBe(0);
      expect(await readFile(join(dir, 'f.txt'), 'utf8')).toBe(['a', 'OURS', 'THEIRS', 'c'].join('\n') + '\n');
      // インデックスは触っていないので、まだ未マージ
      expect((await summary(id)).counts.unmerged).toBe(1);

      await stage(id, { kind: 'paths', paths: ['f.txt'] });
      expect((await summary(id)).counts.unmerged).toBe(0);
      expect((await summary(id)).counts.staged).toBe(1);
    });

    it('未マージでないファイルは読むことも書くこともできない', async () => {
      const id = await openConflicted();
      await write('other.txt', 'x');
      await refresh(id, 'status');

      const selection = { index: 0, startLine: 1, endLine: 5, ourCount: 1, theirCount: 1 };
      expect((await getConflict(id, 'other.txt')).ok).toBe(false);
      expect((await resolveConflict(id, 'other.txt', selection, 'ours')).ok).toBe(false);
      // 書かれていないこと
      expect(await readFile(join(dir, 'other.txt'), 'utf8')).toBe('x');
    });

    it('リポジトリ外のパスと、知らない採り方は拒否する', async () => {
      const id = await openConflicted();
      const selection = { index: 0, startLine: 1, endLine: 5, ourCount: 1, theirCount: 1 };

      // PathOutsideRootError は invalid-path に写る
      expect(kindOf(await getConflict(id, '../外.txt'))).toBe('invalid-path');
      expect(kindOf(await resolveConflict(id, '../外.txt', selection, 'ours'))).toBe('invalid-path');

      // renderer が勝手な文字列を送ってきた場合（白名簿で弾く。契約のスキーマが invalid-input で断る）
      expect(kindOf(await resolveConflict(id, 'f.txt', selection, 'both' as never))).toBe('invalid-input');
    });

    it('座標が壊れている指定は git も書き込みもせずに拒否する', async () => {
      const id = await openConflicted();
      const before = t.commandLog.size;
      // 負の数・整数でない数は形の検査（invalid-input）、範囲が空なのは意味の検査（internal）
      const broken: [Section, string][] = [
        [{ index: -1, startLine: 1, endLine: 5, ourCount: 1, theirCount: 1 }, 'invalid-input'],
        [{ index: 0, startLine: 5, endLine: 5, ourCount: 1, theirCount: 1 }, 'internal'],
        [{ index: 0, startLine: 1, endLine: 5, ourCount: 1.5, theirCount: 1 }, 'invalid-input'],
      ];
      for (const [section, kind] of broken) {
        expect(kindOf(await resolveConflict(id, 'f.txt', section, 'ours')), JSON.stringify(section)).toBe(kind);
      }
      expect(t.commandLog.size).toBe(before);
      expect(await readFile(join(dir, 'f.txt'), 'utf8')).toContain('<<<<<<<');
    });

    it('表示していたものと形が違えば diff-stale で断る', async () => {
      const id = await openConflicted();
      const section = unwrap(await getConflict(id, 'f.txt'))?.sections[0];
      if (section === undefined) throw new Error('衝突が取れていない');

      // StaleDiffError は diff-stale に写る
      expect(
        kindOf(
          await resolveConflict(
            id,
            'f.txt',
            {
              index: section.index,
              startLine: section.startLine,
              endLine: section.endLine,
              ourCount: section.ourCount + 1,
              theirCount: section.theirCount,
            },
            'ours',
          ),
        ),
      ).toBe('diff-stale');
    });
  });

  it('コミットの差分でも、リポジトリ外のパスは拒否する', async () => {
    const id = await openDemo();
    const log = unwrap(await t.api.log.getPage({ session: id, skip: 0 }));
    const oid = log[0]?.oid ?? '';

    // assertInsideRoot が PathOutsideRootError を投げ、窓口が invalid-path に写す
    expect(kindOf(await t.api.log.commitDiff({ session: id, oid, path: '../外.txt' }))).toBe('invalid-path');
    expect((await t.api.log.commitDiff({ session: id, oid, path: OUTSIDE_ABSOLUTE })).ok).toBe(false);
  });

  it('コミットの変更ファイルと、その diff を取得できる（対応表 #21 / #36）', async () => {
    const id = await openDemo();
    const log = unwrap(await t.api.log.getPage({ session: id, skip: 0 }));
    const oid = log[0]?.oid ?? '';

    const files = unwrap(await t.api.log.commitFiles({ session: id, oid }));
    expect(files.length).toBeGreaterThan(0);

    const target = files[0]?.path ?? '';
    const diff = unwrap(await t.api.log.commitDiff({ session: id, oid, path: target }));
    expect(diff?.path).toBe(target);
    // 過去のコミットからはステージできない
    expect(diff?.hunkStageable).toBe(false);
  });

  it('知らないリモート名は拒否する（renderer の値を鵜呑みにしない）', async () => {
    const id = await openDemo();

    expect(kindOf(await t.api.remote.fetch({ session: id, remote: 'どこでもない' }))).toBe('internal');
  });

  it('知らないブランチ名へのプッシュは拒否する', async () => {
    // リモート一覧を読むのはタブを開く瞬間だけ（対応表 #1 → #2 → #3 → #4）
    await runGit(dir, ['remote', 'add', 'origin', 'D:/nowhere.git']);
    const id = await openDemo();

    expect(
      kindOf(await t.api.remote.push({ session: id, remote: 'origin', branch: '存在しない', setUpstream: false })),
    ).toBe('internal');
  });

  it('リモート一覧は git を動かさずスナップショットから返す', async () => {
    await runGit(dir, ['remote', 'add', 'origin', 'D:/nowhere.git']);
    const id = await openDemo();

    const before = t.commandLog.size;
    expect(unwrap(await t.api.remote.list({ session: id }))).toEqual(['origin']);
    expect(t.commandLog.size).toBe(before);
  });

  /*
   * ターミナル起動（決定 26）。renderer からはセッション id しか来ず、
   * 開く場所も実行ファイルも main が決めることを確かめる。
   */
  it('ターミナルはリポジトリルートで起動する（renderer はパスを渡さない）', async () => {
    const id = await openDemo();

    expect(unwrap(await t.api.shell.openTerminal({ session: id }))).toBeNull();

    expect(t.launched).toHaveLength(1);
    expect(t.launched[0]?.exe).toBe('wt.exe');
    expect(t.launched[0]?.cwd).toBe((await sessions())[0]?.root);
  });

  it('git を実行できるターミナルが無ければ、起動せずエラーにする', async () => {
    const id = await openDemo();
    t.terminal = null;

    expect(kindOf(await t.api.shell.openTerminal({ session: id }))).toBe('git-not-found');
    expect(t.launched).toHaveLength(0);
  });

  it('タブを閉じると設定からも消える', async () => {
    const id = await openDemo();
    expect(t.settings.workspace.openRepositories).toHaveLength(1);

    expect(unwrap(await t.api.session.close({ session: id }))).toBeNull();

    expect(await sessions()).toHaveLength(0);
    expect(t.settings.workspace.openRepositories).toHaveLength(0);
  });

  /*
   * Stash 保存モードと解放モード（決定 31 / 対応表 #27〜#31、#45、#46）。
   *
   * ここで見るのは main の門（メッセージ・参照の形・照合・確認）。
   * git 側の挙動そのものは packages/git/test/stash.test.ts が持つ。
   */
  describe('stash（決定 31）', () => {
    /** ステージ済み 1 件・未ステージ 1 件を作ってセッションを開く。 */
    async function openWithStaged(): Promise<string> {
      await write('keep.txt', 'v1');
      await write('stash-me.txt', 'v1');
      await runGit(dir, ['add', '-A']);
      await runGit(dir, ['commit', '-m', 'init']);
      await write('stash-me.txt', 'v2');
      await runGit(dir, ['add', 'stash-me.txt']);
      await write('keep.txt', 'v2');
      return t.open(dir);
    }

    const save = async (id: string, message: string) => unwrap(await t.api.stash.save({ session: id, message }));
    const list = async (id: string) => unwrap(await t.api.stash.list({ session: id }));

    it('ステージの有無を問わず、変更と未追跡がすべて退避される（#27 → #2 → #28）', async () => {
      const id = await openWithStaged();
      await write('loose.txt', 'untracked');
      await refresh(id, 'status');

      const saved = await save(id, '退避のメモ');

      expect(saved.stashes).toHaveLength(1);
      expect(saved.stashes[0]?.ref).toBe('stash@{0}');
      expect(saved.stashes[0]?.message).toContain('退避のメモ');

      // 作業ツリーはクリーンになる
      expect((await summary(id)).counts.total).toBe(0);
      expect(await readFile(join(dir, 'keep.txt'), 'utf8')).toBe('v1');
      expect(await readFile(join(dir, 'stash-me.txt'), 'utf8')).toBe('v1');
      await expect(stat(join(dir, 'loose.txt'))).rejects.toThrow();
    });

    it('中身は oid で読む（変更ファイル一覧と、その 1 ファイルの diff）', async () => {
      const id = await openWithStaged();
      const saved = await save(id, '中身を読む');
      const entry = saved.stashes[0];
      expect(entry).toBeDefined();
      const ref = { index: entry?.index ?? 0, oid: entry?.oid ?? '' };

      const files = unwrap(await t.api.stash.files({ session: id, stash: ref }));
      expect(files).toEqual([
        { status: 'M', path: 'keep.txt', origPath: null },
        { status: 'M', path: 'stash-me.txt', origPath: null },
      ]);

      const diff = unwrap(await t.api.stash.diff({ session: id, stash: ref, path: 'stash-me.txt' }));
      expect(diff?.path).toBe('stash-me.txt');
      // stash から直接ステージはできない
      expect(diff?.hunkStageable).toBe(false);
    });

    it('展開するとブランチへ戻り、pop なら一覧から消える（#30 → #2 → #28）', async () => {
      const id = await openWithStaged();
      const saved = await save(id, '戻す');
      const entry = saved.stashes[0];

      const popped = unwrap(
        await t.api.stash.apply({
          session: id,
          stash: { index: entry?.index ?? 0, oid: entry?.oid ?? '' },
          drop: true,
        }),
      );

      expect(popped.stashes).toHaveLength(0);
      expect(await readFile(join(dir, 'stash-me.txt'), 'utf8')).toBe('v2');
    });

    it('破棄は確認が必須で、確認後に 1 件だけ消える（決定 16）', async () => {
      const id = await openWithStaged();
      const saved = await save(id, '消す');
      const ref = { index: saved.stashes[0]?.index ?? 0, oid: saved.stashes[0]?.oid ?? '' };

      expect(kindOf(await t.api.stash.drop({ session: id, stash: ref }))).toBe('needs-confirmation');
      // 断られた時点では消えていない
      expect(await list(id)).toHaveLength(1);

      const after = unwrap(await confirmed(t.api, t.api.stash.drop({ session: id, stash: ref })));
      expect(after.stashes).toHaveLength(0);
    });

    /*
     * 決定 31 の要。番号は drop / pop のたびにずれるので、古い一覧のまま打つと
     * **別の stash を不可逆に消す**。main は打つ直前に #28 を取り直して照合する。
     */
    it('一覧が古くなっていれば、確認済みでも消さずに断る', async () => {
      const id = await openWithStaged();
      await save(id, '古い');
      await write('stash-me.txt', 'v3');
      await runGit(dir, ['add', 'stash-me.txt']);
      await refresh(id, 'status');
      await save(id, '新しい');

      const stale = await list(id);
      const older = stale[1];
      expect(older?.message).toContain('古い');

      // 表示してから、別の経路で 0 番が落ちて番号がずれた
      await runGit(dir, ['stash', 'drop', 'stash@{0}']);

      // StaleStashError は diff-stale に写る（表示していたものと実物が食い違っている）
      expect(
        kindOf(await confirmed(t.api, t.api.stash.drop({ session: id, stash: { index: older?.index ?? 1, oid: older?.oid ?? '' } }))),
      ).toBe('diff-stale');

      // ずれた先の stash を巻き添えにしていない
      const survived = await list(id);
      expect(survived).toHaveLength(1);
      expect(survived[0]?.message).toContain('古い');
    });

    it('メッセージの制御文字と空を拒否する（一覧のフィールドが壊れるため）', async () => {
      const id = await openWithStaged();

      expect(failure(await t.api.stash.save({ session: id, message: '   ' })).message).toMatch(/メッセージを入力/);
      expect(
        failure(await t.api.stash.save({ session: id, message: 'a' + String.fromCharCode(0x1f) + 'b' })).message,
      ).toMatch(/制御文字/);

      // git は 1 回も動いていない
      expect(await list(id)).toHaveLength(0);
    });

    it('参照の形が壊れている指定は git を打たずに拒否する', async () => {
      const id = await openWithStaged();
      const before = t.commandLog.size;

      // 番号の範囲・oid の形は契約のスキーマが見る
      expect(kindOf(await t.api.stash.files({ session: id, stash: { index: -1, oid: 'a'.repeat(40) } }))).toBe(
        'invalid-input',
      );
      expect(kindOf(await t.api.stash.files({ session: id, stash: { index: 0, oid: 'HEAD~3' } }))).toBe('invalid-input');
      expect(t.commandLog.size).toBe(before);
    });

    it('リポジトリ外のパスの diff は拒否する', async () => {
      const id = await openWithStaged();
      const saved = await save(id, 'パス検証');
      const ref = { index: 0, oid: saved.stashes[0]?.oid ?? '' };

      // assertInsideRoot が PathOutsideRootError を投げ、窓口が invalid-path に写す
      expect(kindOf(await t.api.stash.diff({ session: id, stash: ref, path: '../outside.txt' }))).toBe('invalid-path');
    });

    /*
     * Stash 保存モードのプレビュー（決定 31 / 対応表 #52）。1 パス 1 行の一覧と、
     * HEAD → 作業ツリーの 1 本の diff。index を挟まないので hunk の操作はさせない。
     */
    it('1 パス 1 行の一覧と、HEAD → 作業ツリーの diff を出す（hunk は操作できない）', async () => {
      const id = await openWithStaged();
      // stash-me.txt をステージ後にさらに編集して、ステージ済みかつ未ステージ（MM）にする
      await write('stash-me.txt', 'v3');
      await refresh(id, 'status');

      const all = await page(id, { offset: 0, limit: 50, filter: { group: 'all' } });
      expect(all.entries.map((e) => e.path).sort()).toEqual(['keep.txt', 'stash-me.txt']);
      const staged = await page(id, { offset: 0, limit: 50, filter: { group: 'staged' } });
      const changes = await page(id, { offset: 0, limit: 50, filter: { group: 'changes' } });
      expect(staged.entries.map((e) => e.path)).toContain('stash-me.txt');
      expect(changes.entries.map((e) => e.path)).toContain('stash-me.txt');

      const diff = unwrap(await t.api.diff.get({ session: id, path: 'stash-me.txt', side: 'combined' }));
      const texts = diff?.hunks.flatMap((h) => h.lines.map((l) => l.kind + ':' + l.text)) ?? [];
      // HEAD（v1）から作業ツリー（v3）へ。index の v2 は出てこない
      expect(texts).toContain('removed:v1');
      expect(texts).toContain('added:v3');
      expect(texts.some((x) => x.endsWith(':v2'))).toBe(false);
      expect(diff?.hunkStageable).toBe(false);
    });

    it('diff の指定（side）が壊れていれば git を打たずに拒否する', async () => {
      const id = await openWithStaged();
      const before = t.commandLog.size;
      // 列挙に無い値は契約のスキーマが invalid-input で断る
      expect(kindOf(await t.api.diff.get({ session: id, path: 'keep.txt', side: 'HEAD~1' as never }))).toBe('invalid-input');
      expect(t.commandLog.size).toBe(before);
    });

    /*
     * 2026-11-01 まで（`--staged`）は git 2.35 未満で保存を止めていた。
     * 素の `stash push` は最低要求（2.25）で使えるので、もう止めない。
     */
    it('git 2.25 でも保存できる', async () => {
      const id = await openWithStaged();
      t.gitVersion = GIT_2_25;

      const saved = await save(id, '2.25 でも作れる');
      expect(saved.stashes).toHaveLength(1);
    });
  });

  it('タブを並び替えると一覧と設定（再起動用の openRepositories）の両方に反映される', async () => {
    const first = await openDemo();

    const otherDir = tempDirFor('main-service-tests');
    await mkdir(otherDir, { recursive: true });
    await runGit(otherDir, ['init', '--initial-branch=main']);
    await runGit(otherDir, ['config', 'user.name', 'T']);
    await runGit(otherDir, ['config', 'user.email', 't@example.invalid']);
    try {
      const second = await t.open(otherDir);

      expect(unwrap(await t.api.session.reorder({ order: [second, first] }))).toBeNull();

      const reordered = await sessions();
      expect(reordered.map((s) => s.id)).toEqual([second, first]);
      // 再起動時の復元順（openRepositories）も並び替え後の順序に合わせて更新される
      expect(t.settings.workspace.openRepositories).toEqual(reordered.map((s) => s.root));
    } finally {
      await removeDir(otherDir);
    }
  });

  it('実行ログの一覧は、どのタブの実行かを sessionId で返す（クローンは null）', async () => {
    const id = await openDemo();
    const parentDir = join(dir, 'clones');
    await mkdir(parentDir, { recursive: true });
    unwrap(await t.api.clone.run({ url: dir, parentDir, name: 'copy', mode: 'normal' }));

    const entries = await recent(50);
    expect(entries.filter((e) => logLabel(e)[0] === 'status').every((e) => e.sessionId === id)).toBe(true);
    expect(entries.find((e) => logLabel(e)[0] === 'clone')?.sessionId).toBeNull();
  });

  it('git 未検出なら環境情報で案内し、クローンは例外にせずヒント付きの失敗で返す', async () => {
    const noGit = createTestHost(dir, { noGit: true });

    const env = unwrap(await noGit.api.app.getEnvironment());
    expect(env.gitPath).toBeNull();
    expect(env.warning).toContain('Git for Windows');
    expect(unwrap(await noGit.api.session.list())).toEqual({ sessions: [], activeId: null });

    const outcome = unwrap(
      await noGit.api.clone.run({ url: 'git@github.com:o/r.git', parentDir: dir, name: 'r', mode: 'large' }),
    );
    expect(outcome.result).toBe('failed');
    expect(outcome.hints.map((h) => h.id)).toEqual(['git-not-found']);
  });
});
