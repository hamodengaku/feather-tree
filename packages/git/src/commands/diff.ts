import { commandError } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { runGitStream } from '../execution/spawnGit.js';
import { DIFF_EXTRA } from '../execution/gitEnvironment.js';
import { readWorktreeFile } from '../execution/worktreeFile.js';
import { buildAddedFileDiff, looksBinary, parseUnifiedDiff } from '../parsing/diff.js';
import type { FileDiff } from '../model/types.js';
import type { GitContext } from './context.js';

export interface DiffOptions {
  readonly contextLines?: number;
  readonly maxLines?: number;
  /**
   * パッチを組むために、出力のバイト列のままの写し（`FileDiff.bytewise`）も付ける。
   * hunk の適用（#33 / #34）の直前の取り直しだけが使う（表示では付けない。同じ diff を 2 回解くため）。
   */
  readonly bytewise?: boolean;
}

/**
 * 作業ツリーの diff を**どの 2 点の間で**取るか。
 *
 * - `unstaged`: index → 作業ツリー（#18）
 * - `staged`: HEAD → index（#19）
 * - `combined`: HEAD → 作業ツリー（#52）。ステージの有無を問わない 1 本の diff で、
 *   Stash 保存モードのプレビュー（退避されるもの＝ HEAD からの差すべて）に使う
 */
export type DiffSide = 'unstaged' | 'staged' | 'combined';

/**
 * 1 ファイル分の diff なので本来は一瞬。LFS の smudge フィルタが絡むと
 * 孫プロセス待ちで返らなくなることがあるため上限を置く（区分 `diff`）。
 */
const DIFF = gitCommand({
  rows: [
    { id: 18, title: '未ステージ diff', command: '`diff --unified=3 -- <path>`' },
    { id: 19, title: 'ステージ済み diff', command: '`diff --cached --unified=3 -- <path>`' },
    {
      id: 52,
      title: 'HEAD ↔ 作業ツリーの diff（Stash 保存モードのプレビュー。決定 31）',
      command: '`diff --unified=<n> HEAD -- <path>`',
    },
  ],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (path: string, side: DiffSide, contextLines: number) => [
    'diff',
    ...DIFF_EXTRA,
    `--unified=${contextLines}`,
    // `HEAD` は rev として 1 引数で渡す。コミットが 1 つも無いリポジトリでは git が失敗する
    ...(side === 'staged' ? ['--cached'] : side === 'combined' ? ['HEAD'] : []),
    '--',
    path,
  ],
  label: (path: string) => ['diff', path],
});

/**
 * 対応表 #18 / #19 / #52: 1 ファイルの diff。
 *
 * 一覧表示のために全ファイルの diff を取ることは絶対にしない。
 * 選択された 1 件に対してのみ実行する（docs/01-architecture.md 4 章）。
 */
export async function getFileDiff(
  ctx: GitContext,
  path: string,
  side: DiffSide,
  options: DiffOptions = {},
): Promise<FileDiff | null> {
  const cmd = DIFF.invoke(ctx, [path, side, options.contextLines ?? 3]);
  const chunks: Buffer[] = [];
  const { exit, result } = await runGitStream(
    cmd,
    { push: (chunk: Buffer) => chunks.push(chunk), finish: () => Buffer.concat(chunks) },
    ctx.signal,
  );
  if (exit.code !== 0) throw commandError(cmd, exit);
  const parseOptions = options.maxLines === undefined ? {} : { maxLines: options.maxLines };
  const file = parseUnifiedDiff(result.toString('utf8'), parseOptions)[0] ?? null;
  if (file === null || options.bytewise !== true) return file;
  // 同じ出力をバイトのまま読む（latin1 は 1 バイト = 1 文字なので、書き出すときに元のバイトへ戻る）
  const raw = parseUnifiedDiff(result.toString('latin1'), parseOptions)[0];
  if (raw === undefined) return file;
  return { ...file, bytewise: { preamble: raw.preamble, hunks: raw.hunks } };
}

/**
 * 対応表 #18 / #19 を、**溜めずに**届いた分から渡す（決定 36）。解くのは受け取り側（`parseUnifiedDiff`）。
 * 文脈行数は `getFileDiff` と同じものを渡すこと（hunk の添字が食い違う）。
 */
export async function streamFileDiff(
  ctx: GitContext,
  path: string,
  side: DiffSide,
  contextLines: number,
  push: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const cmd = DIFF.invoke(ctx, [path, side, contextLines]);
  const { exit } = await runGitStream(cmd, { push, finish: () => undefined }, ctx.signal);
  if (exit.code !== 0) throw commandError(cmd, exit);
}

/**
 * 未追跡ファイルの表示内容（**git は 0 プロセス**）。
 *
 * 未追跡ファイルには diff が存在しない。`git diff --no-index` は呼ばない
 * （プロセスが増え、挙動も不安定）。ファイルを直接読んで全行追加として扱う。
 * 中止・読みの作法は execution/worktreeFile.ts に寄せてある。
 *
 * 無い（一覧が古い）ときは読みの失敗をそのまま投げる。
 */
export async function getUntrackedFileDiff(
  ctx: GitContext,
  path: string,
  options: DiffOptions = {},
): Promise<FileDiff> {
  const read = await readWorktreeFile(ctx, path);
  if (read.kind === 'missing') throw read.cause;
  // 中に .git を持つ未追跡ディレクトリ（入れ子のリポジトリ）は --untracked-files=all でも
  // `dir/` の 1 件で来る。読める中身が無いので「差分なし」にする
  if (read.kind !== 'ok') {
    return { path, oldPath: null, binary: false, hunks: [], truncated: false, preamble: [] };
  }
  const buf = read.bytes;

  if (looksBinary(buf)) {
    return { path, oldPath: null, binary: true, hunks: [], truncated: false, preamble: [] };
  }

  return buildAddedFileDiff(
    path,
    buf.toString('utf8'),
    options.maxLines === undefined ? {} : { maxLines: options.maxLines },
  );
}
