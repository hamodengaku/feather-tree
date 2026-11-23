import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GIT_PATH, createRepo, logLabel, removeDir, runGit, tempDirFor, type TestRepo } from '@feathertree/testkit';
import { READ_PREFIX } from '@feathertree/git';
import {
  CommandLog,
  DEFAULT_SETTINGS,
  withRepositorySettings,
  SessionManager,
  displayNameOf,
  locateGit,
  type AppSettings,
  type CloneStage,
  type CommandStart,
} from '../src/index.js';

/**
 * git は / 区切り、Node は OS の区切りを返すので、そのまま比較すると食い違う。
 * resolve() が区切りを揃えるので、あとは大小だけ揃えれば足りる（Windows は大小を区別しない）。
 */
function samePathish(a: string, b: string): boolean {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}

/*
 * ssh の解決結果（実在しなくてよい。組み立てた文字列だけを検証する）。
 * 実際の解決は locateSsh が行い、テストは sshLocator.test.ts にある。
 */
const WIN = process.platform === 'win32';
const SSH_PATH = WIN ? 'C:' + String.fromCharCode(92) + 'ssh.exe' : '/usr/bin/ssh';
const SSH_PATH_Q = WIN ? "'C:/ssh.exe'" : "'/usr/bin/ssh'";
/*
 * 絶対パスかどうかの判定は実行している OS の規則に従うので、素材のパスは OS に合わせる
 * （Windows 以外でドライブレター付きのパスを使うと相対パス扱いになる）。
 */
const KEY_PATH = WIN ? 'C:\\keys\\id_ed25519' : '/keys/id_ed25519';
const KEY_PATH_Q = WIN ? "'C:/keys/id_ed25519'" : "'/keys/id_ed25519'";
const CUSTOM_GIT = WIN ? 'C:/custom/git.exe' : '/custom/git';
const ON_PATH_DIR = WIN ? 'C:\\onpath' : '/onpath';

describe('RepositorySession / SessionManager', () => {
  let repo: TestRepo;
  let dir: string;
  let manager: SessionManager;
  let commandLog: CommandLog;
  let settings: AppSettings;
  /** コマンドバー向けの「実行中」通知（決定 26）を受け取る器。 */
  let started: CommandStart[];
  let ended: string[];

  beforeEach(async () => {
    repo = await createRepo({ suite: 'core-session-tests' });
    dir = repo.dir;

    commandLog = new CommandLog();
    settings = DEFAULT_SETTINGS;
    started = [];
    ended = [];
    manager = new SessionManager({
      gitPath: GIT_PATH,
      sshPath: SSH_PATH,
      tempDir: join(dir, '.ft-tmp'),
      commandLog,
      settings: () => settings,
      onCommandStart: (event) => started.push(event),
      onCommandEnd: (opId) => ended.push(opId),
    });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  async function write(rel: string, content: string): Promise<void> {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }

  it('Electron 無しでリポジトリを開ける（core が electron 非依存である証明）', async () => {
    await write('a.txt', 'x');
    const session = await manager.open(dir);

    expect(session.root.length).toBeGreaterThan(0);
    expect(session.gitDir).toContain('.git');
    expect(session.getStatusSummary().hasSnapshot).toBe(true);
    expect(session.getStatusSummary().counts.untracked).toBe(1);
    expect(session.branches).toHaveLength(0);
    expect(session.remotes).toEqual([]);
  });

  it('コマンドログにはどのタブの実行かが残り、記録のたびに通知される', async () => {
    const notified: string[] = [];
    const unsubscribe = commandLog.onAdd((entry) => notified.push(logLabel(entry)[0] ?? ''));

    const session = await manager.open(dir);

    expect(commandLog.recent(20).every((e) => e.scope === session.id)).toBe(true);
    expect(notified.sort()).toEqual(['for-each-ref', 'remote', 'status']);
    unsubscribe();
    await manager.requestStatusRefresh(session.id);
    expect(notified).toHaveLength(3);
  });

  it('open は status / for-each-ref / remote だけを使う（許可された例外）', async () => {
    await manager.open(dir);
    const args = commandLog.recent(20).map((e) => logLabel(e)[0]);
    expect(args.sort()).toEqual(['for-each-ref', 'remote', 'status']);
  });

  /*
   * クローン（対応表 #37〜#41 → #1）。セッションが立つ前なのでセッションの文脈を通らない。
   * それでもコマンドログには必ず残す（決定 16 の透明性）。git の失敗・中止は例外にせず結果で返る。
   */
  describe('clone', () => {
    let parentDir: string;
    /** 受け取った段階表のスナップショット。 */
    let snapshots: CloneStage[][];

    beforeEach(async () => {
      await write('a.txt', 'x');
      await runGit(dir, ['add', '-A']);
      await runGit(dir, ['commit', '-m', 'first']);
      await write('b.txt', 'y');
      await runGit(dir, ['add', '-A']);
      await runGit(dir, ['commit', '-m', 'second']);
      await runGit(dir, ['branch', 'feature']);
      parentDir = join(dir, 'clones');
      await mkdir(parentDir, { recursive: true });
      snapshots = [];
    });

    const record = (stages: CloneStage[]): void => {
      snapshots.push(stages);
    };
    const stateOf = (stages: readonly CloneStage[], id: string): string | undefined =>
      stages.find((s) => s.id === id)?.state;

    it('クローンしてルート解決だけ行い、コマンドログに残す', async () => {
      const outcome = await manager.clone({ url: pathToFileURL(dir).href, parentDir, name: 'copy', mode: 'normal' }, record);

      expect(outcome.result).toBe('succeeded');
      const session = outcome.session;
      expect(session).not.toBeNull();
      expect(displayNameOf(session?.root ?? '')).toBe('copy');
      expect(manager.activeId).toBe(session?.id);
      expect(session?.getStatusSummary().hasSnapshot).toBe(false);
      const clones = commandLog.recent(20).filter((e) => logLabel(e)[0] === 'clone');
      expect(clones).toHaveLength(1);
      expect(clones[0]?.exitCode).toBe(0);
      expect(clones[0]?.cwd).toBe(parentDir);
      // 実物の git の進捗行で、受信の段階が完了まで進む
      expect(snapshots.length).toBeGreaterThan(1);
      expect(stateOf(outcome.stages, 'clone-receive')).toBe('done');
      expect(outcome.stages.every((s) => s.state !== 'pending' && s.state !== 'running')).toBe(true);
      expect(outcome.log).toContain('$ git clone');
      expect(outcome.followUps).toEqual([]);
      // クローン自体はコマンドバーに映らない（セッションが無い）
      expect(started.some((e) => e.args[0] === 'clone')).toBe(false);
    });

    it('シャローで成功したら、後で打つ推奨コマンド 2 つを返す', async () => {
      const outcome = await manager.clone({ url: pathToFileURL(dir).href, parentDir, name: 'copy', mode: 'shallow' }, record);

      expect(outcome.result).toBe('succeeded');
      expect(outcome.followUps).toHaveLength(2);
      expect(outcome.followUps[1]).toBe('git fetch --unshallow');
    });

    it('失敗してもコマンドログに残り、タブは立たず、ヒントと生ログが返る', async () => {
      const outcome = await manager.clone(
        { url: join(dir, 'nowhere'), parentDir, name: 'copy', mode: 'normal' },
        () => undefined,
      );

      expect(outcome.result).toBe('failed');
      expect(outcome.session).toBeNull();
      expect(outcome.hints.length).toBeGreaterThan(0);
      expect(outcome.log).toContain('終了コード');
      const entry = commandLog.recent(20).find((e) => logLabel(e)[0] === 'clone');
      expect(entry?.exitCode).not.toBe(0);
      expect(entry?.stderr).toBeDefined();
      expect(manager.list()).toHaveLength(0);
    });

    it('大規模モードは shallow → lfs version →（lfs pull）→ config → unshallow の順で、全履歴と全ブランチがそろう', async () => {
      const outcome = await manager.clone({ url: pathToFileURL(dir).href, parentDir, name: 'big', mode: 'large' }, record);

      expect(outcome.result).toBe('succeeded');
      const order = commandLog
        .recent(20)
        .reverse()
        .map((e) => logLabel(e).slice(0, 2).join(' '));
      const lfsPulled = order.includes('lfs pull');
      expect(order).toEqual([
        'clone --depth',
        'lfs version',
        ...(lfsPulled ? ['lfs pull'] : []),
        'config remote.origin.fetch',
        'fetch --unshallow',
      ]);
      expect(stateOf(outcome.stages, 'lfs-check')).toBe('done');
      expect(stateOf(outcome.stages, 'config')).toBe('done');
      // 小さな fetch では git が受信の行を出さないことがある。段階が閉じていること（失敗していないこと）を見る
      expect(
        outcome.stages
          .filter((s) => s.group === 'unshallow')
          .every((s) => s.state === 'done' || s.state === 'skipped'),
      ).toBe(true);
      expect(commandLog.recent(20).find((e) => logLabel(e)[0] === 'fetch')?.exitCode).toBe(0);
      await expect(stat(join(parentDir, 'big', '.git', 'shallow'))).rejects.toThrow();
      expect(outcome.followUps).toEqual([]);
    });

    it('ローカルパスの URL では --depth が無視されるので、unshallow は打たずに省略にする', async () => {
      const outcome = await manager.clone({ url: dir, parentDir, name: 'local', mode: 'large' }, record);

      expect(outcome.result).toBe('succeeded');
      expect(commandLog.recent(20).some((e) => logLabel(e)[0] === 'fetch')).toBe(false);
      expect(outcome.stages.filter((s) => s.group === 'unshallow').every((s) => s.state === 'skipped')).toBe(true);
    });

    it('クローンの途中で中止すると failed（中止）で、タブは立たない', async () => {
      const controller = new AbortController();
      controller.abort();

      const outcome = await manager.clone(
        { url: pathToFileURL(dir).href, parentDir, name: 'stopped', mode: 'large' },
        record,
        controller.signal,
      );

      expect(outcome.result).toBe('failed');
      expect(outcome.cancelled).toBe(true);
      expect(outcome.session).toBeNull();
      expect(outcome.hints[0]?.id).toBe('cancelled');
      expect(outcome.stages.filter((s) => s.group === 'unshallow').every((s) => s.state === 'cancelled')).toBe(true);
    });

    it('クローンが済んだ後に中止すると partial（中止）で、タブは立ち、残りのコマンドを返す', async () => {
      const controller = new AbortController();
      const outcome = await manager.clone(
        { url: pathToFileURL(dir).href, parentDir, name: 'half', mode: 'large' },
        (stages) => {
          // LFS の確認が始まった瞬間に中止する
          if (stateOf(stages, 'lfs-check') === 'running') controller.abort();
        },
        controller.signal,
      );

      expect(outcome.result).toBe('partial');
      expect(outcome.cancelled).toBe(true);
      expect(outcome.session).not.toBeNull();
      expect(outcome.followUps).toContain('git fetch --unshallow');
      expect(stateOf(outcome.stages, 'clone-checkout')).not.toBe('cancelled');
      expect(stateOf(outcome.stages, 'unshallow-receive')).toBe('cancelled');
    });
  });

  /*
   * タブを立てる 2 段階（create → load）。
   * 1 段目で git を走らせてしまうと、UI 側はタブを先に見せられない。
   */
  it('create はルート解決だけで返る（一覧は取らない）', async () => {
    await write('a.txt', 'x');
    const session = await manager.create(dir);

    expect(session.gitDir).toContain('.git');
    expect(session.loaded).toBe(false);
    expect(manager.list()).toHaveLength(1);
    expect(manager.activeId).toBe(session.id);
    // ルート解決（対応表 #1）は記録しない実行（観測の口を載せない）なのでコマンドログにも残らない
    expect(commandLog.size).toBe(0);
  });

  it('load で status / for-each-ref / remote が走り、二度目は走らない', async () => {
    const session = await manager.create(dir);

    await manager.load(session.id);
    expect(session.loaded).toBe(true);
    expect(commandLog.recent(20).map((e) => logLabel(e)[0]).sort()).toEqual([
      'for-each-ref',
      'remote',
      'status',
    ]);

    const before = commandLog.size;
    await manager.load(session.id);
    expect(commandLog.size).toBe(before);
  });

  it('load 中の実行はそのセッションの id で通知される（コマンドバーの絞り込みに使う）', async () => {
    const session = await manager.create(dir);
    await manager.load(session.id);

    expect(started.length).toBeGreaterThan(0);
    expect(started.every((e) => e.sessionId === session.id)).toBe(true);
    expect(ended).toHaveLength(started.length);
  });

  it('読み込み中に閉じられたタブの load は黙って終わる', async () => {
    const session = await manager.create(dir);
    manager.close(session.id);

    await expect(manager.load(session.id)).resolves.toBeUndefined();
    expect(commandLog.size).toBe(0);
  });

  it('同じリポジトリを二重に開かない', async () => {
    const a = await manager.open(dir);
    const b = await manager.open(dir);
    expect(b.id).toBe(a.id);
    expect(manager.list()).toHaveLength(1);
  });

  it('スナップショットの世代番号が更新ごとに進む', async () => {
    const session = await manager.open(dir);
    const before = session.revisions;
    await write('b.txt', 'y');
    await manager.requestStatusRefresh(session.id);
    expect(session.revisions.status).toBeGreaterThan(before.status);
    // status を取り直したら、作業ツリーの世代も進む（中身を読んで作ったものを作り直させる）
    expect(session.revisions.worktree).toBeGreaterThan(before.worktree);
    // 取り直していない断面は進まない
    expect(session.revisions.branches).toBe(before.branches);
    expect(session.getStatusSummary().counts.untracked).toBe(1);
  });

  it('手動更新の連打で git が積み上がらない', async () => {
    const session = await manager.open(dir);
    const before = commandLog.size;

    await Promise.all([
      manager.requestStatusRefresh(session.id),
      manager.requestStatusRefresh(session.id),
      manager.requestStatusRefresh(session.id),
      manager.requestStatusRefresh(session.id),
    ]);

    expect(commandLog.size - before).toBeLessThanOrEqual(2);
  });

  it('タブ切替では git を 1 度も実行しない', async () => {
    const first = await manager.open(dir);

    const other = tempDirFor('core-session-tests');
    await mkdir(other, { recursive: true });
    await runGit(other, ['init', '--initial-branch=main']);
    try {
      const second = await manager.open(other);
      const before = commandLog.size;

      expect(await manager.activate(first.id)).toBe(true);
      expect(await manager.activate(second.id)).toBe(true);
      expect(await manager.activate(first.id)).toBe(true);

      expect(commandLog.size).toBe(before);
    } finally {
      await removeDir(other);
    }
  });

  it('ページングで可視範囲だけを返す', async () => {
    for (let i = 0; i < 50; i += 1) await write(`f${String(i).padStart(3, '0')}.txt`, 'x');
    const session = await manager.open(dir);

    const page = session.getStatusPage(10, 5);
    expect(page.entries).toHaveLength(5);
    expect(page.filteredTotal).toBe(50);
    expect(page.offset).toBe(10);
  });

  it('未追跡ファイルの diff は git を呼ばずに作る', async () => {
    await write('new.txt', 'a');
    const session = await manager.open(dir);
    const before = commandLog.recent(50).filter((e) => logLabel(e)[0] === 'diff').length;

    const diff = await session.getDiff('new.txt', 'unstaged');
    expect(diff?.hunks[0]?.lines).toHaveLength(1);

    const after = commandLog.recent(50).filter((e) => logLabel(e)[0] === 'diff').length;
    expect(after).toBe(before);
    const last = commandLog.recent(5)[0];
    expect(last === undefined ? undefined : logLabel(last)[0]).toBe('read-untracked');
  });

  it('タブを閉じると一覧から消える', async () => {
    const session = await manager.open(dir);
    manager.close(session.id);
    expect(manager.list()).toHaveLength(0);
    expect(manager.get(session.id)).toBeNull();
  });

  it('タブを並び替えられる', async () => {
    const first = await manager.open(dir);

    const other = tempDirFor('core-session-tests');
    await mkdir(other, { recursive: true });
    await runGit(other, ['init', '--initial-branch=main']);
    try {
      const second = await manager.open(other);
      manager.reorder([second.id, first.id]);
      expect(manager.list().map((s) => s.id)).toEqual([second.id, first.id]);
    } finally {
      await removeDir(other);
    }
  });

  it('並び替えで不明な id は無視する', async () => {
    const session = await manager.open(dir);
    manager.reorder(['does-not-exist', session.id]);
    expect(manager.list().map((s) => s.id)).toEqual([session.id]);
  });

  it('並び替えで渡されなかった既存タブは末尾に元の順序で残る', async () => {
    const first = await manager.open(dir);

    const other = tempDirFor('core-session-tests');
    await mkdir(other, { recursive: true });
    await runGit(other, ['init', '--initial-branch=main']);
    try {
      const second = await manager.open(other);
      manager.reorder([]);
      expect(manager.list().map((s) => s.id)).toEqual([first.id, second.id]);
    } finally {
      await removeDir(other);
    }
  });

  it('未追跡はディレクトリに畳まず 1 件ずつ並び、選ぶと中身が出る', async () => {
    await write('sub/a.txt', 'x');
    const session = await manager.open(dir);
    expect(session.getStatusPage(0, 10).entries.map((e) => e.path)).toEqual(['sub/a.txt']);

    const diff = await session.getDiff('sub/a.txt', 'unstaged');
    expect(diff?.hunks).toHaveLength(1);
  });

  /*
   * コマンドバーへの通知（決定 26）。
   * 発火点は文脈の観測の口（git の spawn の 1 か所）なので、ここが守れていれば全 git 実行が映る。
   */
  it('git の実行ごとに開始と終了を通知する', async () => {
    await write('a.txt', 'x');
    const session = await manager.open(dir);

    // 開くと status / for-each-ref / remote が走る（ルート解決は記録しない実行なので観測の口を載せない）
    expect(started.map((e) => e.args[0])).toEqual(['status', 'for-each-ref', 'remote']);
    // 開始と終了は 1 対 1 で、全部終わっている
    expect(ended).toEqual(started.map((e) => e.opId));
    expect(started.every((e) => e.sessionId === session.id)).toBe(true);
    // opId は実行ごとに別のもの
    expect(new Set(started.map((e) => e.opId)).size).toBe(started.length);
    // 記述子の区分が載る（renderer が読み込み帯の扱いを決めるのに使える）
    expect(started.map((e) => [e.kind, e.activity])).toEqual([
      ['read', 'state'],
      ['read', 'state'],
      ['read', 'state'],
    ]);
  });

  it('実行ログの引数は実際に渡した引数そのもの（前置オプションを含む）で、見出しは別の欄に入る', async () => {
    await manager.open(dir);

    const status = commandLog.recent(20).find((e) => logLabel(e)[0] === 'status');
    expect(status?.label).toEqual(['status']);
    expect(status?.args).toEqual([
      ...READ_PREFIX,
      'status',
      '--porcelain=v2',
      '-z',
      '--branch',
      '--untracked-files=all',
      ...(DEFAULT_SETTINGS.preferences.noRenames ? ['--no-renames'] : []),
    ]);
  });

  it('git の実行が失敗しても終了は必ず通知する（コマンドバーに出しっぱなしにしない）', async () => {
    const session = await manager.open(dir);
    started.length = 0;
    ended.length = 0;

    await expect(session.getCommitFiles('0000000000000000000000000000000000000000')).rejects.toThrow();

    expect(started.map((e) => e.args)).toEqual([['show', '0000000']]);
    expect(ended).toEqual([started[0]?.opId]);
    // 失敗も実際の終了コードと stderr で記録される
    const entry = commandLog.recent(1)[0];
    expect(entry?.exitCode).not.toBe(0);
    expect(entry?.stderr).toBeDefined();
  });

  it('git ではない作業が失敗しても終了は必ず通知する', async () => {
    const session = await manager.open(dir);
    started.length = 0;
    ended.length = 0;

    await expect(session.activity(['boom'], () => Promise.reject(new Error('失敗')))).rejects.toThrow('失敗');

    expect(started.map((e) => e.args)).toEqual([['boom']]);
    // git の実行ではないので区分は載らない
    expect(started[0]?.kind).toBeUndefined();
    expect(ended).toEqual([started[0]?.opId]);
  });

  /*
   * 診断 §11 残存指摘: リモートに資格情報埋め込み URL（https://user:TOKEN@host/...）を設定していると、
   * git の stderr にそれがそのまま現れることがある。redactUrl を通さずに commandLog へ渡ると
   * 平文でログに残ってしまう（クローン以外の経路での漏えい）。
   * git の実行は観測の口が伏せる（gitObserver.test.ts）。git ではない作業の記録も同じく伏せる。
   */
  it('git ではない作業の失敗で文面に資格情報が残っていても、コマンドログでは伏せられる', async () => {
    const session = await manager.open(dir);

    const credentialedStderr =
      "fatal: unable to access 'https://user:TOKEN@host/repo.git/': The requested URL returned error: 403";
    await expect(
      session.activity(['read-worktree', 'x'], () => Promise.reject(new Error(credentialedStderr))),
    ).rejects.toThrow();

    const entry = commandLog.recent(20).find((e) => logLabel(e)[0] === 'read-worktree');
    expect(entry?.stderr).toBeDefined();
    expect(entry?.stderr).not.toContain('TOKEN');
    expect(entry?.stderr).toContain('https://***@host/repo.git/');
  });

  /*
   * SSH 鍵の設定（決定 13 の追記）。
   *
   * 文脈はコマンドごとに組み立て直されるので、設定を変えたら**次の git から効く**。
   * セッションを張り直したりアプリを再起動したりする必要は無い。
   */
  describe('SSH 鍵の注入（リポジトリごと）', () => {
    /** 鍵を 1 リポジトリだけに登録した設定を作る。キーは必ず session.root に合わせる。 */
    const withKey = (root: string, key: string): AppSettings =>
      withRepositorySettings(DEFAULT_SETTINGS, root, { sshKeyPath: key });

    it('鍵が未登録なら env を持たない（ユーザーの ssh 設定に任せる）', async () => {
      const session = await manager.create(dir);
      expect(session.context().env).toBeUndefined();
    });

    it('鍵を登録すると GIT_SSH_COMMAND が文脈に載り、変更が次の実行から効く', async () => {
      const session = await manager.create(dir);

      settings = withKey(session.root, KEY_PATH);
      expect(session.context().env).toEqual({
        GIT_SSH_COMMAND: SSH_PATH_Q + ' -i ' + KEY_PATH_Q + ' -o IdentitiesOnly=yes',
      });

      settings = DEFAULT_SETTINGS;
      expect(session.context().env).toBeUndefined();
    });

    /** ここが「リポジトリごと」の肝。別のリポジトリの鍵を巻き添えにしない。 */
    it('他のリポジトリの登録は、このリポジトリに漏れない', async () => {
      const session = await manager.create(dir);

      settings = withKey('D:\\work\\other-repo', 'C:\\keys\\other_ed25519');
      expect(session.context().env).toBeUndefined();
    });

    it('ssh が見つかっていなければ、鍵を登録しても注入しない（bare 名は渡さない）', async () => {
      const noSsh = new SessionManager({
        gitPath: GIT_PATH,
        sshPath: null,
        tempDir: join(dir, '.ft-tmp'),
        commandLog,
        settings: () => settings,
      });
      const session = await noSsh.create(dir);

      settings = withKey(session.root, KEY_PATH);
      expect(session.context().env).toBeUndefined();
    });
  });
});

describe('補助関数', () => {
  it('表示名はパスの末尾要素', () => {
    expect(displayNameOf('D:/work/feather-tree')).toBe('feather-tree');
    expect(displayNameOf('D:/work/feather-tree/')).toBe('feather-tree');
  });

  it('git.exe を探索できる（この環境には git がある）', async () => {
    const found = await locateGit({ env: process.env });
    expect(found).not.toBeNull();
    expect(found?.source).toBe('path');
  });

  it('設定パスが存在すればそれを最優先する', async () => {
    const found = await locateGit({
      configuredPath: CUSTOM_GIT,
      env: process.env,
      exists: (p) => Promise.resolve(p === CUSTOM_GIT),
    });
    expect(found).toEqual({ gitPath: CUSTOM_GIT, source: 'configured' });
  });

  /*
   * 設定値も絶対パスでなければ採らない（2026-09-19 追加、診断 1-A）。
   *
   * 相対パスを許すと、存在確認（access）はプロセスの cwd 基準なのに実行は
   * `cwd: リポジトリルート` で spawn されるため、確認したファイルと起動される
   * ファイルが別物になりうる。エラーにはせず PATH 探索へ落とす。
   */
  it('設定パスが相対パス・bare 名なら採らず、PATH 探索へ落とす', async () => {
    for (const configured of ['git.exe', './git.exe', 'tools\\git.exe']) {
      const found = await locateGit({
        configuredPath: configured,
        env: { PATH: ON_PATH_DIR },
        // 相対の候補も「存在する」と答えるが、それでも採ってはいけない
        exists: (p) => Promise.resolve(p === configured || p.startsWith(ON_PATH_DIR)),
        queryRegistry: () => Promise.resolve(null),
      });
      expect(found?.source).toBe('path');
      expect(found?.gitPath).not.toBe(configured);
    }
  });

  it('どこにも無ければ null（導入案内は上位層の責務）', async () => {
    const found = await locateGit({
      env: { PATH: 'C:/nowhere' },
      exists: () => Promise.resolve(false),
      queryRegistry: () => Promise.resolve(null),
    });
    expect(found).toBeNull();
  });
});

describe('起動時のタブ復元', () => {
  let dirs: string[];
  let manager: SessionManager;
  let commandLog: CommandLog;

  beforeEach(async () => {
    dirs = [];
    for (let i = 0; i < 3; i += 1) {
      const dir = tempDirFor('core-session-tests');
      await mkdir(dir, { recursive: true });
      await runGit(dir, ['init', '--initial-branch=main']);
      await runGit(dir, ['config', 'user.name', 'T']);
      await runGit(dir, ['config', 'user.email', 't@example.invalid']);
      dirs.push(dir);
    }

    commandLog = new CommandLog();
    manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(dirs[0] ?? '.', '.ft-tmp'),
      commandLog,
      settings: () => DEFAULT_SETTINGS,
    });
  });

  afterEach(async () => {
    for (const dir of dirs) {
      await removeDir(dir);
    }
  });

  it('全タブを復元するが、一覧を取得するのはアクティブな 1 つだけ', async () => {
    const restored = await manager.restore(dirs);

    expect(restored).toHaveLength(3);
    expect(manager.list()).toHaveLength(3);

    // status / for-each-ref / remote が走るのは 1 リポジトリ分だけ
    const args = commandLog.recent(50).map((e) => logLabel(e)[0]);
    expect(args.filter((a) => a === 'status')).toHaveLength(1);
    expect(args.filter((a) => a === 'for-each-ref')).toHaveLength(1);

    const first = manager.get(restored[0] ?? '');
    expect(first?.loaded).toBe(true);
    expect(manager.get(restored[1] ?? '')?.loaded).toBe(false);
    expect(manager.get(restored[2] ?? '')?.loaded).toBe(false);
  });

  it('未読み込みタブに切り替えたときだけ、その 1 つを読み込む', async () => {
    const restored = await manager.restore(dirs);
    const second = restored[1] ?? '';
    const before = commandLog.size;

    await manager.activate(second);

    expect(manager.get(second)?.loaded).toBe(true);
    expect(commandLog.size - before).toBe(3);

    // 2 回目の切替では git を 1 度も実行しない
    const after = commandLog.size;
    await manager.activate(second);
    expect(commandLog.size).toBe(after);
  });

  it('開けないリポジトリは黙って飛ばす', async () => {
    const missing = tempDirFor('core-session-tests');
    const restored = await manager.restore([missing, ...dirs]);
    expect(restored).toHaveLength(3);
  });

  it('既に開いているリポジトリは二重に復元しない', async () => {
    await manager.restore(dirs);
    const again = await manager.restore(dirs);
    expect(again).toHaveLength(0);
    expect(manager.list()).toHaveLength(3);
  });

  /*
   * 壊れた `.git` を持つフォルダを開くと、git のリポジトリ探索が**親へ遡って**
   * 別のリポジトリのルートを返す（2026-09-19 実測: HEAD を消した .git で exit=0）。
   * 検査が無いと、利用者は「壊れたフォルダを開いたのに別のリポジトリのタブが出る」
   * ——既に開いていればタブが切り替わるだけ——という挙動に遭う。
   */
  it('壊れた .git を持つフォルダは、親リポジトリのタブにすり替わらない', async () => {
    const outer = dirs[0] ?? "";
    const broken = join(outer, 'broken-clone');
    await mkdir(broken, { recursive: true });
    await runGit(broken, ['init', '--initial-branch=main']);
    await rm(join(broken, '.git', 'HEAD'));

    // 前提の確認: git 自身は成功して親を返す（この前提が崩れたらテストの意味が変わる）
    const restored = await manager.restore([broken]);

    expect(restored).toHaveLength(0);
    expect(manager.list()).toHaveLength(0);
    const failure = manager.restoreFailures.find((f) => samePathish(f.root, broken));
    expect(failure?.reason).toBe('broken');
  });

  it('リポジトリのサブディレクトリなら、従来どおりルートのタブが立つ（退行防止）', async () => {
    const outer = dirs[0] ?? "";
    const sub = join(outer, 'src', 'nested');
    await mkdir(sub, { recursive: true });

    const restored = await manager.restore([sub]);

    expect(restored).toHaveLength(1);
    expect(samePathish(manager.get(restored[0] ?? "")?.root ?? "", outer)).toBe(true);
  });

  it('ルート解決が時間内に終わらなければ、そのタブは諦めて次へ進む', async () => {
    // git の起動だけで数十 ms かかるので、1ms では必ず間に合わない
    const startedAt = Date.now();
    const restored = await manager.restore(dirs, undefined, { rootTimeoutMs: 1 });
    const elapsed = Date.now() - startedAt;

    expect(restored).toHaveLength(0);
    expect(manager.restoreFailures).toHaveLength(3);
    /*
     * 打ち切りは「signal を送る」と「時間で捨てる」の二重になっている（#resolveWithin）ので、
     * どちらが先に立つかはレースで決まる。reason を 1 つに決め打つと偶発的に落ちるため、
     * **諦めて次へ進んだこと**そのものを見る: 全件が失敗として残り、
     * 実 git の所要時間（1 件あたり約 60ms）を素直に待った場合よりずっと速く返る。
     */
    expect(manager.restoreFailures.every((f) => f.reason === 'timeout' || f.reason === 'error')).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
  });

  /*
   * 1 件あたりの上限だけでは、タブが 20 枚あれば最悪 20 倍待つ。
   * 全体の予算を使い切ったら残りは開かずに起動を進める——スプラッシュの保険タイマー
   * （10 秒）を追い越すと、本体ウィンドウが生まれる前にアプリが終了しうるため。
   */
  it('全体の予算を使い切ったら、残りは開かずに起動を進める', async () => {
    const restored = await manager.restore(dirs, undefined, { totalBudgetMs: 0 });

    expect(restored).toHaveLength(0);
    expect(manager.restoreFailures.every((f) => f.reason === 'skipped')).toBe(true);
    expect(manager.restoreFailures).toHaveLength(3);
  });
});
