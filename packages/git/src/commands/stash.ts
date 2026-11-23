import { runGitChecked } from '../execution/checked.js';
import { gitCommand, shortOid } from '../execution/descriptor.js';
import { DIFF_EXTRA } from '../execution/gitEnvironment.js';
import { parseNameStatus } from '../parsing/log.js';
import { parseStashList } from '../parsing/stash.js';
import { parseUnifiedDiff } from '../parsing/diff.js';
import type { CommitFileChange, FileDiff, StashEntry } from '../model/types.js';
import type { DiffOptions } from './diff.js';
import type { GitContext } from './context.js';

/** 対応表 #28 のフォーマット（docs/02-git-command-map.md「stash 一覧」）。 */
const STASH_LIST_FORMAT = ['%gd', '%H', '%P', '%aI', '%gs'].join('%x1f') + '%x00';

/**
 * `stash@{n}` を**この層で組み立てる**。
 *
 * 呼び出し側（core / main）から参照の文字列を受け取らないのは、`pop` / `drop` が
 * その文字列をそのまま git に渡す＝**取り違えると不可逆**だから。整数だけを受け取り、
 * 形は 1 箇所で作る（docs/02-git-command-map.md #27〜#31「参照の渡し方」）。
 */
function stashRef(index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError('stash の番号が不正です: ' + String(index));
  }
  return 'stash@{' + String(index) + '}';
}

/*
 * 書き込み系（#27 / #29 / #30 / #31）はタイムアウトを付けない（区分 `none`）。
 * 読み取り系は、一覧（#28）が reflog の件数で決まるので #3 と同じ `refs`、
 * 1 件ぶんの中身（#45 / #46）は diff と同じ `diff`。
 */

const STASH_PUSH = gitCommand({
  rows: [
    {
      id: 27,
      title: 'stash 作成（追跡済みの変更と未追跡をすべて）',
      command: '`stash push --include-untracked --message=<msg>`',
    },
  ],
  kind: 'write',
  timeout: 'none',
  args: (message: string) => ['stash', 'push', '--include-untracked', `--message=${message}`],
  label: () => ['stash', 'push', '--include-untracked'],
});

const STASH_LIST = gitCommand({
  rows: [{ id: 28, title: 'stash 一覧', command: '`stash list --format=<下記>`' }],
  kind: 'read',
  activity: 'view',
  timeout: 'refs',
  args: () => ['stash', 'list', `--format=${STASH_LIST_FORMAT}`],
  label: () => ['stash', 'list'],
});

const STASH_APPLY = gitCommand({
  rows: [
    { id: 29, title: 'stash 適用', command: '`stash apply stash@{<n>}`' },
    { id: 30, title: 'stash 適用して削除', command: '`stash pop stash@{<n>}`' },
  ],
  kind: 'write',
  timeout: 'none',
  args: (index: number, drop: boolean) => ['stash', drop ? 'pop' : 'apply', stashRef(index)],
  label: (_index: number, drop: boolean) => ['stash', drop ? 'pop' : 'apply'],
});

const STASH_DROP = gitCommand({
  rows: [{ id: 31, title: 'stash 破棄', command: '`stash drop stash@{<n>}`', confirm: '要' }],
  kind: 'write',
  timeout: 'none',
  args: (index: number) => ['stash', 'drop', stashRef(index)],
  label: () => ['stash', 'drop'],
});

const STASH_SHOW = gitCommand({
  rows: [{ id: 45, title: 'stash の変更ファイル一覧', command: '`stash show --include-untracked --name-status -z <oid>`' }],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (oid: string) => ['stash', 'show', '--include-untracked', '--name-status', '-z', oid],
  label: (oid: string) => ['stash', 'show', shortOid(oid)],
});

const STASH_DIFF = gitCommand({
  rows: [
    {
      id: 46,
      title: 'stash 内の 1 ファイルの diff',
      command:
        '`diff --no-color --no-ext-diff --unified=<n> <oid>^ <oid> -- <path>`（未追跡だけの場合は `<oid>^3`）',
    },
  ],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (oid: string, path: string, contextLines: number, fromUntracked: boolean) => [
    'diff',
    ...DIFF_EXTRA,
    `--unified=${contextLines}`,
    `${oid}^`,
    fromUntracked ? `${oid}^3` : oid,
    '--',
    path,
  ],
  label: (oid: string, path: string) => ['diff', shortOid(oid), path],
});

/**
 * 対応表 #27: 追跡済みの変更（ステージの有無を問わない）と未追跡ファイルを**すべて**
 * stash に退避する（決定 31。2026-11-01 改訂）。
 *
 * `--include-untracked` が入れるのは ignore されていない未追跡だけ（ignore 済みまで入れる
 * `--all` は付けない）。変更一覧（#2）も `--ignored` なしなので、画面に出ているものと一致する。
 *
 * **退避するものが無いと git は exit 0 のまま stash を作らない**（`No local changes to save`）。
 * ここでは見分けず、押させないのは renderer（一覧が 0 件なら保存ボタンを止める）。
 *
 * 旧版の `--staged` は、ステージ後に同じ箇所を編集したファイルなどで
 * `Cannot remove worktree changes` になり、stash だけ積まれて変更が残っていた
 * （docs/02-git-command-map.md #27 の実測表 5 行目）。素の push ではその段が無い。
 *
 * メッセージは `--message=<msg>` の 1 引数で渡す（`-m <msg>` と違い、先頭が `-` でも
 * オプションとして解釈されない）。制御文字は core 側で弾いてある。
 */
export async function pushStash(ctx: GitContext, message: string): Promise<void> {
  await runGitChecked(STASH_PUSH.invoke(ctx, [message]), ctx.signal);
}

/** 対応表 #28: stash の一覧。 */
export async function listStashes(ctx: GitContext): Promise<StashEntry[]> {
  const { stdout } = await runGitChecked(STASH_LIST.invoke(ctx, []), ctx.signal);
  return parseStashList(stdout);
}

/**
 * 対応表 #29 / #30: stash をブランチへ展開する。
 *
 * `drop` が真なら `pop`（展開して一覧から消す）、偽なら `apply`（展開して残す）。
 *
 * **`--index` は付けない。** 付けると「stash した時のステージ状態のまま戻る」が、
 * 実測では index に別ファイルのステージがあるだけで失敗し、しかも**失敗する前に
 * 利用者の index が reset される**（`Index was not unstashed.` と出るが、
 * ステージ済みだったものは未ステージに戻っている）。戻ってくる変更が未ステージ扱いに
 * なることを画面に明記するほうが安全（決定 31）。
 */
export async function applyStash(ctx: GitContext, index: number, drop: boolean): Promise<void> {
  await runGitChecked(STASH_APPLY.invoke(ctx, [index, drop]), ctx.signal);
}

/** 対応表 #31: stash を破棄（不可逆・確認必須）。 */
export async function dropStash(ctx: GitContext, index: number): Promise<void> {
  await runGitChecked(STASH_DROP.invoke(ctx, [index]), ctx.signal);
}

/**
 * 対応表 #45: stash の変更ファイル一覧。
 *
 * **参照は生の oid で渡す**（`stash@{n}` は drop / pop のたびにずれるため）。
 * `git stash show` は stash の形をしたコミットなら oid でも受け付ける（実測）。
 *
 * `--include-untracked` を付けるのは、**`-u` 付きで作られた stash**（#27 もそう作る）の
 * 未追跡ファイルまで一覧に出すため。
 *
 * 出力は `show --name-status -z`（#21）とまったく同じ形なので `parseNameStatus` を共有する。
 */
export async function getStashFiles(ctx: GitContext, oid: string): Promise<CommitFileChange[]> {
  const { stdout } = await runGitChecked(STASH_SHOW.invoke(ctx, [oid]), ctx.signal);
  return parseNameStatus(stdout);
}

export interface StashDiffOptions extends DiffOptions {
  /**
   * 第 3 親（未追跡コミット）を相手に diff を取る。
   *
   * `-u` 付きで作られた stash の「未追跡としてだけ入っているファイル」は
   * `<oid>^ <oid>` の diff に現れない（実測）。そのときだけ呼び出し側が真で打ち直す。
   */
  readonly fromUntracked?: boolean;
}

/**
 * 対応表 #46: stash 内の 1 ファイルの diff。
 *
 * `<oid>^`（第 1 親＝ stash を作ったときの HEAD）から `<oid>`（＝退避した内容）への差分。
 * `git stash show -p <oid> -- <path>` は使えない（実測で `Too many revisions specified`。
 * `stash show` はパス指定を受け付けない）ので、素の `diff` を 2 点指定で打つ。
 *
 * 戻りは作業ツリー／コミットの diff と同じ `FileDiff`。描画側が 1 つの形だけを相手にできる。
 */
export async function getStashFileDiff(
  ctx: GitContext,
  oid: string,
  path: string,
  options: StashDiffOptions = {},
): Promise<FileDiff | null> {
  const { stdout } = await runGitChecked(
    STASH_DIFF.invoke(ctx, [oid, path, options.contextLines ?? 3, options.fromUntracked === true]),
    ctx.signal,
  );
  const files = parseUnifiedDiff(
    stdout,
    options.maxLines === undefined ? {} : { maxLines: options.maxLines },
  );
  return files[0] ?? null;
}
