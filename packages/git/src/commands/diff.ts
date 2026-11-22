import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { commandFor } from '../execution/gitCommand.js';
import { GitCancelledError, GitCommandError } from '../execution/errors.js';
import { DIFF_EXTRA, READ_PREFIX } from '../execution/gitEnvironment.js';
import { DIFF_TIMEOUT_MS, runGitText } from '../execution/spawnGit.js';
import { buildAddedFileDiff, looksBinary, parseUnifiedDiff } from '../parsing/diff.js';
import type { FileDiff } from '../model/types.js';
import type { GitContext } from './context.js';

export interface DiffOptions {
  readonly contextLines?: number;
  readonly maxLines?: number;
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
  const args = [
    ...READ_PREFIX,
    'diff',
    ...DIFF_EXTRA,
    `--unified=${options.contextLines ?? 3}`,
  ];
  if (side === 'staged') args.push('--cached');
  // `HEAD` は rev として 1 引数で渡す。コミットが 1 つも無いリポジトリでは git が失敗する
  else if (side === 'combined') args.push('HEAD');
  args.push('--', path);

  const { exit, stdout } = await runGitText(
    // 1 ファイル分の diff なので本来は一瞬。LFS の smudge フィルタが絡むと
    // 孫プロセス待ちで返らなくなることがあるため上限を置く。
    commandFor(ctx, args, { timeoutMs: DIFF_TIMEOUT_MS }),
    ctx.signal,
  );
  if (exit.code !== 0) throw new GitCommandError(['diff'], exit.code, exit.stderr);

  const files = parseUnifiedDiff(stdout, options.maxLines === undefined ? {} : { maxLines: options.maxLines });
  return files[0] ?? null;
}

/**
 * 未追跡ファイルの表示内容。
 *
 * 未追跡ファイルには diff が存在しない。`git diff --no-index` は呼ばない
 * （プロセスが増え、挙動も不安定）。ファイルを直接読んで全行追加として扱う。
 *
 * **ここには timeoutMs が無い。** git を起動しないので spawnGit のタイマーが存在しない。
 * 代わりに readFile へ AbortSignal を渡し、他の操作と同じように利用者のキャンセルで
 * 抜けられるようにしている（切断されたネットワークドライブ上のファイルで固まらないため）。
 * 中断時の例外は git 層の他の API と揃えて GitCancelledError に寄せる。
 */
export async function getUntrackedFileDiff(
  ctx: GitContext,
  path: string,
  options: DiffOptions = {},
): Promise<FileDiff> {
  const absolute = join(ctx.cwd, path);
  let buf: Buffer;
  try {
    buf = await readFile(absolute, ctx.signal === undefined ? {} : { signal: ctx.signal });
  } catch (err) {
    if (ctx.signal?.aborted === true) throw new GitCancelledError();
    // 中に .git を持つ未追跡ディレクトリ（入れ子のリポジトリ）は --untracked-files=all でも
    // `dir/` の 1 件で来る。読める中身が無いので「差分なし」にする
    if ((err as { code?: unknown } | null)?.code === 'EISDIR') {
      return { path, oldPath: null, binary: false, hunks: [], truncated: false, preamble: [] };
    }
    throw err;
  }

  if (looksBinary(buf)) {
    return { path, oldPath: null, binary: true, hunks: [], truncated: false, preamble: [] };
  }

  return buildAddedFileDiff(
    path,
    buf.toString('utf8'),
    options.maxLines === undefined ? {} : { maxLines: options.maxLines },
  );
}
