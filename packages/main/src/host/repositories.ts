import { displayNameOf, repositorySettingsFor, type RepositorySession, type SessionManager } from '@feathertree/core';
import type { SessionDto } from '@feathertree/ipc';
import type { HostDeps } from './host.js';

/**
 * 開いたリポジトリに付いて回る設定の書き込み。タブを開く経路（ローカル・クローン）と設定画面の両方が使う。
 */

/** 開いているタブの並びを設定に残す（次回の起動で復元される）。 */
export async function rememberOpenTabs(deps: HostDeps, sessions: SessionManager): Promise<void> {
  await deps.settings.updateWorkspace({ openRepositories: sessions.list().map((s) => s.root) });
}

/** 開いたリポジトリを設定に残し、DTO にして返す。 */
export async function rememberOpened(
  deps: HostDeps,
  sessions: SessionManager,
  session: RepositorySession,
): Promise<SessionDto> {
  await rememberOpenTabs(deps, sessions);
  return { id: session.id, root: session.root, displayName: displayNameOf(session.root) };
}

/**
 * そのリポジトリに使う SSH 鍵を設定へ書く（決定 13 の 2026-09-19 改定 2）。
 * null なら登録を消す。**リポジトリ別の値なので、他のリポジトリの登録は触らない。**
 */
export async function rememberSshKey(deps: HostDeps, root: string, keyPath: string | null): Promise<void> {
  if (repositorySettingsFor(deps.settings.current, root).sshKeyPath === keyPath) return;
  await deps.settings.updateRepository(root, { sshKeyPath: keyPath });
}
