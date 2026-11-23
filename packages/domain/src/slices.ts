/**
 * セッションの状態の「断面」と、その世代（docs/08-refactor-plan.md 4.4）。
 *
 * セッションが持つ状態を、古くなる単位で分けて名前を付ける。操作は「どの断面が古くなるか」を宣言し
 * （core の effects.ts）、main のセッションはその世代を進めて、中身を持っている断面だけを取り直す。
 * 画面（renderer）は世代の変化を見て、自分が出している断面だけを読み直す。
 *
 * 以前は、操作ごとに「どれを取り直すか」を main が手で書き、renderer も操作ごとに「どれを読み直すか」を手で書いていた。
 * 2 つの表が別々に育つので、片方だけ直して表示が古いまま残る不具合が繰り返し起きていた（同 2 章 A）。
 *
 * main と renderer の両方が同じ名前で話すので、定義はここ（domain）に置く。
 */
export const SLICES = ['status', 'branches', 'remotes', 'stashes', 'log', 'worktree'] as const;

/**
 * - `status`   … 対応表 #2 のスナップショット（HEAD を含む）。**main が中身を持つ**
 * - `branches` … #3。main が中身を持つ
 * - `remotes`  … #4。main が中身を持つ
 * - `stashes`  … #28。世代だけ。中身は見ている画面が取りに来る（Stash 解放モードを開かない人に 1 本も打たせない）
 * - `log`      … #20。世代だけ（同じ理由）
 * - `worktree` … 作業ツリーと index の中身の世代。**アプリが作業ツリーへ書くたび**と、**status を取り直すたび**に進む。
 *                diff・未マージの比較・Unity・Excel のように「ファイルの中身を読んで作るもの」は、この世代を鍵にする
 */
export type SliceName = (typeof SLICES)[number];

/** 断面ごとの世代。0 は「まだ一度も取っていない／動いていない」。進むことしかない。 */
export type Revisions = Readonly<Record<SliceName, number>>;

export const ZERO_REVISIONS: Revisions = { status: 0, branches: 0, remotes: 0, stashes: 0, log: 0, worktree: 0 };

/** `next` で世代が進んだ断面（`previous` より大きいもの）。 */
export function advancedSlices(previous: Revisions, next: Revisions): SliceName[] {
  return SLICES.filter((slice) => next[slice] > previous[slice]);
}
