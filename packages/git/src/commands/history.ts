import { commandError, runGitChecked } from '../execution/checked.js';
import { gitCommand, shortOid } from '../execution/descriptor.js';
import { classifyGitFailure } from '../execution/failure.js';
import { DIFF_EXTRA } from '../execution/gitEnvironment.js';
import { runGitText } from '../execution/spawnGit.js';
import { parseLog, parseNameStatus } from '../parsing/log.js';
import { parseUnifiedDiff } from '../parsing/diff.js';
import type { CommitFileChange, CommitSummary, FileDiff } from '../model/types.js';
import type { DiffOptions } from './diff.js';
import type { GitContext } from './context.js';

/** %b は改行を含むので必ず最後に置く（parseLog がそれを前提にしている）。 */
const LOG_FORMAT =
  ['%H', '%h', '%P', '%an', '%ae', '%aI', '%cn', '%ce', '%cI', '%s', '%b'].join('%x1f') + '%x00';

export interface LogOptions {
  readonly maxCount?: number;
  readonly skip?: number;
  /** 'all' は全 ref の先端から（既定）、'head' は HEAD から辿れるものだけ。 */
  readonly scope?: 'all' | 'head';
}

/*
 * ここの読み取りはいずれも 1 件ぶん（件数で打ち切った履歴・1 コミット・1 ファイル）なので本来は短い。
 * 壊れた object DB を引いたときに履歴タブが無反応にならないよう上限を置く（区分 `diff`）。
 */

const LOG = gitCommand({
  rows: [
    {
      id: 20,
      title: '履歴取得',
      command: '`log --format=<下記> --max-count=<n> [--skip=<n>] --all` / `log --format=<下記> --max-count=<n> [--skip=<n>] HEAD`',
    },
  ],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (options: LogOptions) => [
    'log',
    `--format=${LOG_FORMAT}`,
    `--max-count=${options.maxCount ?? 200}`,
    ...(options.skip !== undefined && options.skip > 0 ? [`--skip=${options.skip}`] : []),
    options.scope === 'head' ? 'HEAD' : '--all',
  ],
  // コミットが 1 つも無いリポジトリの履歴は「空」であって失敗ではない（getLog が空配列を返す条件と同じ）
  benign: (exit) => isEmptyHistory(exit.stderr),
});

const HEAD_MESSAGE = gitCommand({
  rows: [{ id: 50, title: 'HEAD のメッセージ全文（amend の初期値）', command: '`log -1 --format=%B HEAD`' }],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: () => ['log', '-1', '--format=%B', 'HEAD'],
  label: () => ['log', '-1'],
  benign: (exit) => isEmptyHistory(exit.stderr),
});

const SHOW_FILES = gitCommand({
  rows: [{ id: 21, title: 'コミット詳細の変更ファイル一覧', command: '`show --name-status -z --format= <sha>`' }],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (oid: string) => ['show', ...DIFF_EXTRA, '--name-status', '-z', '--format=', oid],
  label: (oid: string) => ['show', shortOid(oid)],
});

const SHOW_FILE_DIFF = gitCommand({
  rows: [{ id: 36, title: 'コミット内の 1 ファイルの diff', command: '`show --unified=<n> --format= <sha> -- <path>`' }],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (oid: string, path: string, contextLines: number) => [
    'show',
    ...DIFF_EXTRA,
    `--unified=${contextLines}`,
    '--format=',
    oid,
    '--',
    path,
  ],
  label: (oid: string, path: string) => ['show', shortOid(oid), path],
});

/** コミットが 1 つも無いリポジトリの log の失敗か（そのときは「空」として扱う）。 */
function isEmptyHistory(stderr: string): boolean {
  const reasons = classifyGitFailure(stderr);
  return reasons.includes('no-commits-yet') || reasons.includes('unknown-revision');
}

/**
 * 対応表 #20: 履歴取得。
 *
 * 範囲は既定で **`--all`**（ローカル・リモート追跡・タグのすべての先端から辿る）。
 * HEAD だけを辿るとまだマージしていないブランチの先端が 1 つも出ず、
 * グラフ（決定 20）がレーン 1 本の直線にしかならないため。
 * `scope: 'head'` は利用者が「現在のブランチ履歴のみ」を選んだときだけ（2026-09-30）。
 * マージで取り込んだ側枝のコミットは含む（`--first-parent` は付けない）。
 * 件数は必ず `--max-count` で打ち切るので、ref が何百あっても所要時間は件数で決まる。
 */
export async function getLog(ctx: GitContext, options: LogOptions = {}): Promise<CommitSummary[]> {
  const cmd = LOG.invoke(ctx, [options]);
  const { exit, stdout } = await runGitText(cmd, ctx.signal);

  // コミットが 1 つも無いリポジトリでは失敗する。空配列として扱う。
  if (exit.code !== 0) {
    if (isEmptyHistory(exit.stderr)) return [];
    throw commandError(cmd, exit);
  }

  return parseLog(stdout);
}

/**
 * 対応表 #50: HEAD のコミットメッセージ全文（件名 + 本文）。amend の初期値に使う。
 *
 * コミットが 1 つも無いリポジトリでは null。末尾の改行は落とす。
 */
export async function getHeadMessage(ctx: GitContext): Promise<string | null> {
  const cmd = HEAD_MESSAGE.invoke(ctx, []);
  const { exit, stdout } = await runGitText(cmd, ctx.signal);
  if (exit.code !== 0) {
    if (isEmptyHistory(exit.stderr)) return null;
    throw commandError(cmd, exit);
  }
  return stdout.trimEnd();
}

/** 対応表 #21: コミットの変更ファイル一覧。 */
export async function getCommitFiles(ctx: GitContext, oid: string): Promise<CommitFileChange[]> {
  const { stdout } = await runGitChecked(SHOW_FILES.invoke(ctx, [oid]), ctx.signal);
  return parseNameStatus(stdout);
}

/**
 * 対応表 #36: コミット 1 点における 1 ファイルの diff。
 *
 * #18 / #19 と同じ unified diff だが、対象が作業ツリーではなくコミットなので別の呼び出しにしてある。
 *
 * **マージコミットでは何も返らない（null）。** `git show` は `-m` / `-c` / `--cc` を付けない限り
 * 複数親のコミットの diff を出さない。これは git の既定であり、アプリ側で `-m` を足して
 * 取り繕うことはしない（決定 6 —「素の git と 1:1」）。
 */
export async function getCommitFileDiff(
  ctx: GitContext,
  oid: string,
  path: string,
  options: DiffOptions = {},
): Promise<FileDiff | null> {
  const { stdout } = await runGitChecked(
    SHOW_FILE_DIFF.invoke(ctx, [oid, path, options.contextLines ?? 3]),
    ctx.signal,
  );
  const files = parseUnifiedDiff(
    stdout,
    options.maxLines === undefined ? {} : { maxLines: options.maxLines },
  );
  return files[0] ?? null;
}
