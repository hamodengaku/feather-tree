import { isAbsolute } from 'node:path';
import { formatSshCommand } from '@feathertree/domain';
import { repositorySettingsFor, type AppSettings } from '../settings/schema.js';

/**
 * 設定した SSH 秘密鍵を git に伝えるための `GIT_SSH_COMMAND` を組み立てる（決定 13 の追記）。
 *
 * **引用規則は domain の `sshCommand.ts` が持つ**（設定画面の表示と同じ関数）。
 * ここは「絶対パスか」（OS の規則に依る）だけを先に見る。
 *
 * ssh か鍵のどちらかが無い／不正（相対パス・制御文字・空）なら null を返す＝
 * **何も注入しない**。注入しなければ、ユーザー自身の `GIT_SSH_COMMAND` /
 * `core.sshCommand` がそのまま効く（決定 13 の「OS の機構に完全委譲」を壊さない）。
 */
export function buildSshCommand(sshPath: string | null, keyPath: string | null): string | null {
  if (sshPath === null || keyPath === null) return null;
  if (!isAbsolute(sshPath) || !isAbsolute(keyPath)) return null;
  return formatSshCommand(sshPath, keyPath);
}

/**
 * そのリポジトリに登録された鍵。未登録なら null。
 *
 * 鍵は**リポジトリごと**に持つ（決定 13 の 2026-09-19 改定 2）。ホストごとに鍵を
 * 使い分けるのが普通で、アプリ全体に 1 本だと別ホストの認証を巻き添えにするため。
 */
export function sshKeyFor(settings: AppSettings, repositoryRoot: string): string | null {
  return repositorySettingsFor(settings, repositoryRoot).sshKeyPath;
}

/**
 * そのリポジトリで git に足す環境変数を作る。
 *
 * 鍵が未登録（あるいは ssh が見つかっていない）なら**空**を返す。呼び出し側は
 * 結果をそのまま `GitContext.env` へ渡せばよい。ここで作った値が効くのは
 * **このアプリが spawn した git だけ**で、ユーザーの環境変数にも git config の
 * ファイルにも一切触れない（CLAUDE.md 規約 3）。
 * ただし git の解決順では `core.sshCommand` に優先する点に注意。
 */
export function gitSshEnv(
  sshPath: string | null,
  keyPath: string | null,
): Readonly<Record<string, string>> {
  const command = buildSshCommand(sshPath, keyPath);
  return command === null ? {} : { GIT_SSH_COMMAND: command };
}
