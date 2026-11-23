import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/**
 * テスト用の使い捨てリポジトリ（docs/08-refactor-plan.md R0）。
 *
 * 以前は各テストファイルが `TEST_ROOT` / `GIT_PATH` / `git()` を個別に持っており、
 * init のあとの config がファイルごとに違っていた。ここが唯一の実装。
 *
 * CLAUDE.md 規約 2 により os.tmpdir() は使わず、リポジトリ内の .tmp/ 配下に作る。
 * ここで実行する git は「本リポジトリのソース管理」ではなく本アプリの検証対象。
 */

/** テストで使う git。環境変数で差し替えられる（別の版の git で回すため）。 */
export const GIT_PATH = process.env['FT_TEST_GIT'] ?? 'git';

/** リポジトリのルート直下の .tmp/。 */
const TMP_ROOT = resolve(import.meta.dirname, '../../../.tmp');

/**
 * 使い捨てディレクトリの置き場（`.tmp/<suite>/<乱数>`）。まだ作らない。
 *
 * suite を分けてあるのは、テストファイルごとに後始末の失敗（Windows の EBUSY）が
 * 残っても、どのテストの残骸かが分かるようにするため。
 */
export function tempDirFor(suite: string): string {
  return join(TMP_ROOT, suite, randomBytes(8).toString('hex'));
}

/** GitContext と同じ形。testkit は git パッケージを参照しないので、構造だけを合わせる。 */
export interface TestGitContext {
  readonly gitPath: string;
  readonly cwd: string;
  readonly tempDir: string;
}

export interface TestRepo {
  readonly dir: string;
  readonly ctx: TestGitContext;
  /** 前準備の git。stdout を返し、終了コードが 0 でなければ reject する。 */
  run(...args: string[]): Promise<string>;
  /** 文字列（UTF-8）またはバイト列を書く。親ディレクトリは作る。 */
  write(relPath: string, content: string | Uint8Array): Promise<void>;
  /** バイト列をそのまま書く（`write` にバイト列を渡すのと同じ。既存の呼び出しのために残す）。 */
  writeBytes(relPath: string, content: Uint8Array): Promise<void>;
  /** 作業ツリーのファイルを UTF-8 で読む。 */
  read(relPath: string): Promise<string>;
  /** 作業ツリーのファイルをバイト列で読む。 */
  readBytes(relPath: string): Promise<Uint8Array>;
  /**
   * base → topic（相手側）と main（自分側）で書き換えて、マージで衝突させる。
   * マージは衝突で exit 1 になるのが正しいので、失敗は握りつぶす。
   */
  conflict(
    relPath: string,
    base: string | Uint8Array,
    theirs: string | Uint8Array,
    ours: string | Uint8Array,
  ): Promise<void>;
  cleanup(): Promise<void>;
}

export interface CreateRepoOptions {
  /** `.tmp/` 直下のフォルダ名。既定は `git-tests`。 */
  readonly suite?: string;
  /** false なら `git init` をしない（リポジトリでないフォルダの検証用）。既定は true。 */
  readonly init?: boolean;
}

/**
 * 使い捨てリポジトリを作る。
 *
 * 利用者の設定に影響されないよう、名前・メール・署名・改行変換を明示する
 * （`core.autocrlf` を書かないと、Windows の既定で LF が CRLF に化けて行数の検証がずれる）。
 */
export async function createRepo(options: CreateRepoOptions = {}): Promise<TestRepo> {
  const dir = tempDirFor(options.suite ?? 'git-tests');
  await mkdir(dir, { recursive: true });

  const write = async (relPath: string, content: string | Uint8Array): Promise<void> => {
    const target = join(dir, relPath);
    await mkdir(dirname(target), { recursive: true });
    if (typeof content === 'string') await writeFile(target, content, 'utf8');
    else await writeFile(target, content);
  };
  const run = (...args: string[]): Promise<string> => runGit(dir, args);

  const repo: TestRepo = {
    dir,
    ctx: { gitPath: GIT_PATH, cwd: dir, tempDir: join(dir, '.ft-tmp') },
    run,
    write,
    writeBytes: (relPath, content) => write(relPath, content),
    read: (relPath) => readFile(join(dir, relPath), 'utf8'),
    readBytes: async (relPath) => new Uint8Array(await readFile(join(dir, relPath))),
    async conflict(relPath, base, theirs, ours) {
      await write(relPath, base);
      await run('add', '-A');
      await run('commit', '-m', 'base');
      await run('switch', '-c', 'topic');
      await write(relPath, theirs);
      await run('commit', '-am', 'topic');
      await run('switch', 'main');
      await write(relPath, ours);
      await run('commit', '-am', 'main');
      await run('merge', 'topic').catch(() => undefined);
    },
    cleanup: () => removeDir(dir),
  };

  if (options.init !== false) {
    await run('init', '--initial-branch=main');
    await run('config', 'user.name', 'FeatherTree Test');
    await run('config', 'user.email', 'test@example.invalid');
    await run('config', 'commit.gpgsign', 'false');
    await run('config', 'core.autocrlf', 'false');
  }
  return repo;
}

/** すべてをステージしてコミットする。 */
export async function commitAll(repo: Pick<TestRepo, 'run'>, message: string): Promise<void> {
  await repo.run('add', '-A');
  await repo.run('commit', '-m', message);
}

/**
 * 使い捨てディレクトリの削除。
 *
 * Windows では git のプロセスやウイルス対策がハンドルを掴んでいて EBUSY / EPERM になることがある。
 * 数回リトライし、それでも消えなければ諦める（.tmp/ 配下なので残っても無害）。
 * 同期版の rm は使わない（CLAUDE.md「この環境の癖」1）。
 */
export async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    } catch {
      await new Promise((res) => setTimeout(res, 300));
    }
  }
}

/** 検証用リポジトリに対する生の git 実行。テストの前準備と、結果の確認にだけ使う。 */
export function runGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((res, rej) => {
    const child = spawn(GIT_PATH, [...args], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.on('error', rej);
    child.on('close', (code) => {
      if (code === 0) res(out);
      else rej(new Error(`git ${args.join(' ')} failed (${String(code)}): ${err}`));
    });
  });
}
