import { SessionOperations, type HunkSelection, type OperationTarget, type RepositorySession } from '@feathertree/core';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/**
 * 作業ツリーへの書き込み操作（対応表 #5〜#11、#33、#34）。
 *
 * 対象は「範囲指定」で受け取り、パスの一覧は core がスナップショットから組み立てる。
 * パッチの本文は受け取らない（届くのは座標と指紋だけ。`00-decisions.md`「やらないこと」）。
 */
export function worktreeHandlers(host: Host): Handlers<'worktree'> {
  /** renderer から来たパスがリポジトリ配下であることを確かめる。 */
  const guardTarget = (session: RepositorySession, target: OperationTarget): OperationTarget => {
    if (target.kind === 'paths') {
      for (const path of target.paths) host.inRoot(session, path);
    }
    return target;
  };

  /**
   * hunk 操作の入力の検査。形（非負の整数であること）は契約のスキーマが見ているので、
   * ここで見るのは意味だけ——指定が空でないこと、行の指定が昇順・重複なしで hunk の行数に収まること。
   *
   * 昇順・重複なしを求めるのは `buildHunkPatch` が前提にしている形だからで、lineCount 未満であることは
   * 「表示していたものと同じ hunk か」の指紋とも噛み合う。Unity モードでは 1 回の選択に数百の行添字が
   * 載るので、壊れた配列がそのまま core へ流れないようここで止める（決定 32）。
   */
  const guardHunks = (
    session: RepositorySession,
    path: string,
    hunks: readonly HunkSelection[],
  ): readonly HunkSelection[] => {
    host.inRoot(session, path);
    if (hunks.length === 0) {
      throw new HandlerError({ kind: 'internal', message: '対象の差分が選ばれていません。' });
    }
    for (const hunk of hunks) {
      if (hunk.lines === null) continue;
      let previous = -1;
      for (const line of hunk.lines) {
        if (line <= previous || line >= hunk.lineCount) {
          throw new HandlerError({ kind: 'internal', message: '差分の行指定が不正です。' });
        }
        previous = line;
      }
    }
    return hunks;
  };

  return {
    stage: ({ session, target }, ctx) => {
      const ops = host.ops(session);
      return ops.stage(guardTarget(host.session(session), target), ctx.signal);
    },

    unstage: ({ session, target }, ctx) => {
      const ops = host.ops(session);
      return ops.unstage(guardTarget(host.session(session), target), ctx.signal);
    },

    stageHunks: ({ session, path, hunks }, ctx) => {
      const ops = host.ops(session);
      return ops.stageHunks(path, guardHunks(host.session(session), path, hunks), ctx.signal);
    },

    unstageHunks: ({ session, path, hunks }, ctx) => {
      const ops = host.ops(session);
      return ops.unstageHunks(path, guardHunks(host.session(session), path, hunks), ctx.signal);
    },

    discard: ({ session, target }, ctx) => {
      const ops = host.ops(session);
      const guarded = guardTarget(host.session(session), target);
      ctx.requireConfirmed(SessionOperations.confirmationFor('discard'));
      return ops.discard(guarded, ctx.signal);
    },

    deleteUntracked: ({ session, target }, ctx) => {
      ctx.requireConfirmed(SessionOperations.confirmationFor('deleteUntracked'));
      const ops = host.ops(session);
      return ops.deleteUntracked(guardTarget(host.session(session), target), ctx.signal);
    },

    commit: ({ session, message, amend }, ctx) => {
      if (message.trim().length === 0) {
        throw new HandlerError({ kind: 'internal', message: 'コミットメッセージが空です。' });
      }
      ctx.requireConfirmed(SessionOperations.confirmationFor('commit', { amend }));
      return host.ops(session).commit(message, { amend }, ctx.signal);
    },
  };
}
