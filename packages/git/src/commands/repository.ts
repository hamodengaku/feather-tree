import { commandError, runGitChecked } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { runGitText } from '../execution/spawnGit.js';
import type { GitVersion, RepositoryLocation } from '../model/types.js';
import type { GitContext } from './context.js';

/**
 * 対応表 #1。切断された UNC / オフラインの OneDrive 上のフォルダを開くと、ここだけが延々と返らない。
 * 本来は一瞬で終わる読み取りなので、短く打ち切って「開けません」と言うほうが正しい（`quick`）。
 */
const REV_PARSE = gitCommand({
  rows: [{ id: 1, title: 'リポジトリを開く（検証）', command: '`rev-parse --show-toplevel --absolute-git-dir`' }],
  kind: 'read',
  timeout: 'quick',
  args: () => ['rev-parse', '--show-toplevel', '--absolute-git-dir'],
  label: () => ['rev-parse', '--show-toplevel'],
});

const REMOTE = gitCommand({
  rows: [{ id: 4, title: 'リモート一覧の取得', command: '`remote`' }],
  kind: 'read',
  timeout: 'refs',
  args: () => ['remote'],
});

/**
 * 対応表 #32。リポジトリも作業ツリーも読まない一瞬の処理である一方、起動時に 1 回だけ走り、
 * これが返らないとアプリが起動画面から先へ進まない（利用者から見れば完全な無反応）。
 * 性質としては #1 rev-parse と同じなので同じ区分（`quick`）にする。
 * `--version` は前置オプションを付けない（素の `git --version` と同じ形で打つ）。
 */
const VERSION = gitCommand({
  rows: [{ id: 32, title: 'git バージョン確認（起動時 1 回）', command: '`--version`' }],
  kind: 'read',
  timeout: 'quick',
  prefix: [],
  args: () => ['--version'],
});

/**
 * 対応表 #1: リポジトリを開く（検証）。
 * ルートと .git ディレクトリを 1 回の実行で取得する。
 */
export async function resolveRepository(ctx: GitContext): Promise<RepositoryLocation> {
  const cmd = REV_PARSE.invoke(ctx, []);
  const { exit, stdout } = await runGitChecked(cmd, ctx.signal);

  const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const root = lines[0];
  const gitDir = lines[1];
  // 出力が欠けていたら stdout を理由として渡す（stderr は空のことが多い）
  if (root === undefined || gitDir === undefined) throw commandError(cmd, { ...exit, stderr: stdout });

  return { root, gitDir };
}

/** 対応表 #4: リモート名の一覧。 */
export async function listRemotes(ctx: GitContext): Promise<string[]> {
  const { stdout } = await runGitChecked(REMOTE.invoke(ctx, []), ctx.signal);
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}

/** #32 が読む文脈。リポジトリの外で打つので、一時フォルダは要らない。 */
export type GitVersionContext = Omit<GitContext, 'tempDir'>;

/** 対応表 #32: git のバージョン確認（起動時 1 回）。 */
export async function getGitVersion(ctx: GitVersionContext): Promise<GitVersion> {
  const cmd = VERSION.invoke(ctx, []);
  const { exit, stdout } = await runGitText(cmd, ctx.signal);
  if (exit.code !== 0) throw commandError(cmd, exit);

  const raw = stdout.trim();
  const m = /([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(raw);
  return {
    raw,
    major: m === null ? 0 : Number.parseInt(m[1] ?? '0', 10),
    minor: m === null ? 0 : Number.parseInt(m[2] ?? '0', 10),
    patch: m === null ? 0 : Number.parseInt(m[3] ?? '0', 10),
  };
}
