/**
 * FeatherTree 固有のエラーの種別。
 *
 * core（例外を種別へ写す）と ipc（renderer へ返す形）の両方が使う。以前は 2 か所に別々に書いてあり、
 * 片方に足して忘れても型検査が何も言わなかった（docs/08-refactor-plan.md 4.6）。
 * 汎用の種別（cancelled / invalid-path / invalid-input / needs-confirmation / internal）は土台（base-contract）が持つ。
 */
export type AppErrorKind =
  | 'git-not-found'
  | 'git-failed'
  | 'not-a-repository'
  | 'no-session'
  /** 表示していたもの（diff・stash の一覧・比較）と実物が食い違っている。取り直してからやり直す。 */
  | 'diff-stale'
  | 'too-many-paths';
