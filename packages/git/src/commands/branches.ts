import { commandError, runGitChecked } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { classifyGitFailure } from '../execution/failure.js';
import { runGitText } from '../execution/spawnGit.js';
import { parseRefList } from '../parsing/refList.js';
import type { BranchRef } from '../model/types.js';
import type { GitContext } from './context.js';

const FORMAT = [
  '%(refname)',
  '%(objectname)',
  '%(HEAD)',
  '%(upstream:short)',
  '%(upstream:track,nobracket)',
  '%(committerdate:iso-strict)',
  '%(contents:subject)',
].join('%1f');

/** 所要時間は ref 数だけで決まる。数千 ref でも数秒なので、60 秒（区分 `refs`）に達したら異常。 */
const FOR_EACH_REF = gitCommand({
  rows: [{ id: 3, title: 'ブランチ一覧の取得', command: '`for-each-ref --format=<下記> refs/heads refs/remotes`' }],
  kind: 'read',
  timeout: 'refs',
  args: () => ['for-each-ref', `--format=${FORMAT}`, 'refs/heads', 'refs/remotes'],
});

/*
 * ここから下（#12 / #14 / #16 / #35 / #47 / #51）は書き込み系なので**タイムアウトを付けない**（区分 `none`）。
 * 作業ツリーの書き換えやマージは、巨大リポジトリでは分単位でかかりうる
 * 「人が待つと決めた操作」であり、途中で打ち切ると中途半端な状態を残す。
 * 中断は利用者の明示的なキャンセル（AbortSignal）だけで行う。
 */

const SWITCH = gitCommand({
  rows: [{ id: 12, title: 'ブランチ切替', command: '`switch -- <branch>`' }],
  kind: 'write',
  timeout: 'none',
  args: (branchName: string) => ['switch', '--', branchName],
});

const SWITCH_TRACK = gitCommand({
  rows: [{ id: 47, title: 'リモートブランチをローカルへ取り出して切替', command: '`switch --track -- <remote>/<branch>`' }],
  kind: 'write',
  timeout: 'none',
  args: (remoteBranch: string) => ['switch', '--track', '--', remoteBranch],
  label: () => ['switch', '--track'],
});

const SWITCH_CREATE = gitCommand({
  rows: [{ id: 14, title: 'ブランチ作成して切替', command: '`switch -c <name> -- [<start-point>]`' }],
  kind: 'write',
  timeout: 'none',
  args: (name: string, startPoint: string) => ['switch', '-c', name, '--', startPoint],
  label: () => ['switch', '-c'],
});

const MERGE = gitCommand({
  rows: [{ id: 35, title: 'ブランチをマージ', command: '`merge -- <branch>`', confirm: '要' }],
  kind: 'write',
  timeout: 'none',
  args: (branchName: string) => ['merge', '--', branchName],
});

const MERGE_ABORT = gitCommand({
  rows: [{ id: 51, title: 'マージを取り消す（コンフリクト中。決定 32・34）', command: '`merge --abort`', confirm: '要' }],
  kind: 'write',
  timeout: 'none',
  args: () => ['merge', '--abort'],
  label: () => ['merge', '--abort'],
});

const BRANCH_DELETE = gitCommand({
  rows: [{ id: 16, title: 'ブランチ削除', command: '`branch -d -- <name>` / 強制は `-D`', confirm: '要（`-D` 時）' }],
  kind: 'write',
  timeout: 'none',
  args: (branchName: string, force: boolean) => ['branch', force ? '-D' : '-d', '--', branchName],
  label: (_branchName: string, force: boolean) => ['branch', force ? '-D' : '-d'],
});

/** 対応表 #3: ローカル・リモートのブランチ一覧。 */
export async function listBranches(ctx: GitContext): Promise<BranchRef[]> {
  const { stdout } = await runGitChecked(FOR_EACH_REF.invoke(ctx, []), ctx.signal);
  return parseRefList(stdout);
}

/**
 * 対応表 #12: ブランチ切替。
 *
 * `branchName` の直前に `--` を置く（3-B）。ref 名は `git branch -- -foo` のように
 * git 自身が正式にサポートする形で先頭 `-` を持てるため、`--` が無いと
 * `switch --discard-changes` のような未コミット変更の無警告破棄オプションを注入されうる。
 * 実測（.tmp/release-prep/f1-lab）: `switch -- <branch>` は通常の切替と同じ結果になる。
 * main 側の一覧照合（knownSwitchTarget）と多重防御にする。
 */
export async function switchBranch(ctx: GitContext, branchName: string): Promise<void> {
  await runGitChecked(SWITCH.invoke(ctx, [branchName]), ctx.signal);
}

/**
 * 対応表 #47: リモートブランチをローカルへ取り出して切替（`<remote>/<branch>` を渡す）。
 *
 * `--track` はローカル枝の名前をリモート名を除いた部分から自分で決め、上流も張る。
 * DWIM（`switch -- <branch>` にリモート名なしの名前を渡す）でも同じことが起きるが、
 * **同名のブランチを持つリモートが 2 つあると `matched multiple (2) remote tracking branches`
 * で失敗する**（実測）。利用者はリモートペインで「どの origin の枝か」を選んでいるので、
 * その選択をそのまま git に渡す。
 *
 * `--` はリモート追跡名の直前（switch と同じ理由）。実測: `switch --track -- origin/feature/x`
 * は通常の `--track` と同じ結果になる。
 * ローカルに同名の枝が既にあると `a branch named '<name>' already exists` で失敗するので、
 * 呼び出し側（main）は一覧を見て、その場合は #12 の通常の切替を選ぶ。
 */
export async function switchToRemoteBranch(ctx: GitContext, remoteBranch: string): Promise<void> {
  await runGitChecked(SWITCH_TRACK.invoke(ctx, [remoteBranch]), ctx.signal);
}

/**
 * 対応表 #14: ブランチを作成して切替。push は行わない。
 *
 * `-c` は次のトークンを無条件にブランチ名として消費する（`-c` 自身が必須引数を取るため、
 * そこにオプション文字列の注入余地は無い）。危険なのは 2 番目の位置引数（起点）なので、
 * `--` は `startPoint` の直前に置く: `switch -c <name> -- <startPoint>`。
 * 実測: `switch -c -- <name> <startPoint>` は `--` の後を `-c` の引数として解釈できず失敗する
 * （`-c` と名前の間に `--` を割り込ませてはいけない）。
 */
export async function createBranch(ctx: GitContext, name: string, startPoint: string): Promise<void> {
  await runGitChecked(SWITCH_CREATE.invoke(ctx, [name, startPoint]), ctx.signal);
}

/**
 * 対応表 #35: 現在のブランチへ <branchName> をマージする。
 *
 * fast-forward を禁止しない（`--no-ff` を付けない）。git の既定に従う。
 * コンフリクトは exit != 0 で返るので、呼び出し側でエラーとして扱う
 * （自動 abort はしない。競合ファイルは作業ツリーに残す）。
 *
 * `branchName` の直前に `--` を置く（3-B、switch と同じ理由）。実測: `merge -- <branch>` は
 * 通常のマージと同じ結果になる。main 側の一覧照合（knownLocalBranch）と多重防御にする。
 */
export async function mergeBranch(ctx: GitContext, branchName: string): Promise<void> {
  // 競合の説明は stdout に出る（stderr は空）。分類できるよう両方を渡す
  await runGitChecked(MERGE.invoke(ctx, [branchName]), ctx.signal, { withStdout: true });
}

/**
 * 対応表 #51: 試行中のマージを取り消す（`merge --abort`。Unity モード・Excel 差分モードの「マージをキャンセル」。
 * 決定 32・34）。
 *
 * 作業ツリーと index をマージを始める前に戻す。取り消せるマージが無い（MERGE_HEAD が無い。リベース・stash の適用・
 * cherry-pick による衝突）と git が断るので、そのまま GitCommandError にする（errorMapping が文言にする）。
 * 名前を渡さないので `--` は要らない。
 */
export async function abortMerge(ctx: GitContext): Promise<void> {
  await runGitChecked(MERGE_ABORT.invoke(ctx, []), ctx.signal, { withStdout: true });
}

/** `branch -d` が「未マージ」を理由に断った（`-D` なら消せる）。 */
export class BranchNotMergedError extends Error {
  readonly branchName: string;

  constructor(branchName: string) {
    super(`ブランチ「${branchName}」はマージされていません。`);
    this.name = 'BranchNotMergedError';
    this.branchName = branchName;
  }
}

/**
 * 対応表 #16: ローカルブランチの削除。**リモートには触れない**（`push --delete` は打たない）。
 *
 * まず `-d`（マージ済みのときだけ消える）で打ち、未マージで断られたら
 * `BranchNotMergedError` を投げる。`force` は確認を経た後の `-D`。
 * `branchName` の直前に `--` を置く（名前渡しの規則。merge / switch と同じ理由）。
 */
export async function deleteBranch(ctx: GitContext, branchName: string, force: boolean): Promise<void> {
  const cmd = BRANCH_DELETE.invoke(ctx, [branchName, force]);
  const { exit } = await runGitText(cmd, ctx.signal);
  if (exit.code === 0) return;
  if (!force && classifyGitFailure(exit.stderr).includes('branch-not-fully-merged')) {
    throw new BranchNotMergedError(branchName);
  }
  throw commandError(cmd, exit);
}
