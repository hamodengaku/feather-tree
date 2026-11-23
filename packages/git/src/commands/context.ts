import type { GitObserver } from '../execution/observation.js';

/**
 * 1 コマンド実行に必要な文脈。呼び出し側（core 層）が組み立てる。
 * git 層はここに書かれた値だけを使い、環境から勝手に何かを読まない。
 */
export interface GitContext {
  /** git.exe の絶対パス。 */
  readonly gitPath: string;
  /** 実行時の作業ディレクトリ（リポジトリルート）。 */
  readonly cwd: string;
  /** 一時ファイルの置き場。os.tmpdir() を直接使わず注入する。 */
  readonly tempDir: string;
  /**
   * この文脈で実行する git すべてに足す環境変数（設定 sshKeyPath 由来の
   * `GIT_SSH_COMMAND` 等）。**呼び出し側が決めた値だけ**がここに入る。
   * 共通の固定値（`GIT_TERMINAL_PROMPT` 等）は上書きできない（buildGitEnv が最後に被せる）。
   */
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  /**
   * この文脈で走る git すべての開始と終了を受け取る口（実行ログ・実行中の表示）。
   * 観測点は spawn の 1 か所だけなので、コマンドを足しても通知を書き足す必要が無い。
   */
  readonly observe?: GitObserver;
}
