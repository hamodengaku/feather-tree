import { BrokenRepositoryError, type RepositorySession } from '@feathertree/core';
import type { SessionDto, SessionStateDto } from '@feathertree/ipc';
import { HandlerError } from '../errors.js';
import type { Ctx, Host } from '../host/host.js';
import { rememberOpenTabs, rememberOpened } from '../host/repositories.js';
import type { Handlers } from './types.js';

export function stateOf(session: RepositorySession): SessionStateDto {
  return {
    id: session.id,
    revs: session.revisions,
    head: session.snapshot?.head ?? null,
    counts: session.getStatusSummary().counts,
  };
}

/**
 * 壊れた `.git`（git が親リポジトリを返す）を UI に出せるエラーへ写す。
 *
 * 素通しすると kind が 'internal' になり、「内部エラーが発生しました。」としか出ない。
 */
function asOpenError(err: unknown): unknown {
  if (err instanceof BrokenRepositoryError) {
    return new HandlerError({
      kind: 'not-a-repository',
      message: 'このフォルダの .git は読めません。壊れている可能性があります。',
      detail: err.message,
    });
  }
  return err;
}

/**
 * タブ（リポジトリのセッション）。
 *
 * **タブを立てるのは 2 段階**（`pickAndCreate` → `load`）。タブが立ってアクティブになってから
 * git が走らないと、実行中の表示がどのタブのものか決まらず、コマンドバーに何も出ないまま
 * 固まって見えるため（決定 26）。
 */
export function sessionHandlers(host: Host): Handlers<'session'> {
  const { deps } = host;

  /** 対応表 #1（ルート解決）だけでタブを立てる。開いたリポジトリは設定に残す。 */
  const create = async (root: string, ctx: Ctx): Promise<SessionDto> => {
    const sessions = host.sessions();
    try {
      const session = await sessions.create(root, ctx.signal);
      return await rememberOpened(deps, sessions, session);
    } catch (err) {
      throw asOpenError(err);
    }
  };

  return {
    pickAndCreate: async (_input, ctx) => {
      const picked = await deps.pickDirectory();
      if (picked === null) return null;
      return create(picked, ctx);
    },

    load: async ({ session }, ctx) => {
      await host.sessions().load(session, ctx.signal);
      return null;
    },

    list: () => {
      const sessions = deps.sessions();
      if (sessions === null) return { sessions: [], activeId: null };
      return { sessions: sessions.list(), activeId: sessions.activeId };
    },

    activate: async ({ session }, ctx) => {
      // 復元直後の未読み込みタブに切り替えたときだけ、その 1 つを読み込む
      await host.sessions().activate(session, ctx.signal);
      return null;
    },

    close: async ({ session }) => {
      const sessions = host.sessions();
      /*
       * **閉じる前に走行中を止める。** タブが消えた後も git が走り続けると、
       * 誰も結果を受け取らないまま孤児として残る（決定 26 の実行ログにも出口が無い）。
       */
      host.abortSession(session);
      sessions.close(session);
      await rememberOpenTabs(deps, sessions);
      return null;
    },

    refresh: async ({ session, scope }, ctx) => {
      const sessions = host.sessions();
      if (scope === 'full') await sessions.requestFullRefresh(session, ctx.signal);
      else await sessions.requestStatusRefresh(session, ctx.signal);
      return stateOf(host.session(session));
    },

    reorder: async ({ order }) => {
      const sessions = host.sessions();
      sessions.reorder(order);
      await rememberOpenTabs(deps, sessions);
      return null;
    },
  };
}
