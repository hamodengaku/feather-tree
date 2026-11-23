import type { SessionChange } from '@feathertree/core';
import type { Emit } from './host.js';

/**
 * セッションの断面の世代が進んだことを、renderer への通知（`sessionChanged`）に写す。
 *
 * 発火点はセッションの 1 か所（core の `RepositorySession`。操作・更新 1 つにつき 1 回）なので、
 * 操作を足しても通知を書き足さない。アプリ本体（index.ts）とテスト用の土台（test/testHost.ts）が同じものを使う。
 */
export function sessionChangeNotifier(emit: Emit): (sessionId: string, change: SessionChange) => void {
  return (sessionId, change) => emit('sessionChanged', { sessionId, revs: change.revs, changed: change.changed });
}
