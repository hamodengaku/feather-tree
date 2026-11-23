import { BranchNotMergedError, SessionOperations, type RepositorySession } from '@feathertree/core';
import { localBranchNameOf } from '@feathertree/domain';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/**
 * `switch` の対象を決める。renderer は**一覧に出ている名前そのまま**を渡す
 * （ローカルなら `feature/x`、リモートなら `origin/feature/x`）。
 *
 * リモートを渡されたときの行き先は 2 通りある:
 *  - 同じ名前（リモート名を除いた部分）のローカル枝が既にある → #12 でそこへ切り替える。
 *    `#47`（`switch --track`）は `a branch named '<name>' already exists` で失敗するため（実測）。
 *    **上流の内容は取り込まない**。取り込みたければプル（#23）かマージ（#35）を使う
 *  - 無い → #47 で取り出す。新しいローカル枝ができるので、呼び出し側は一覧も取り直す
 *
 * 照合は**一覧との突き合わせ**（3-B）。DWIM 任せ（リモート名を落とした名前を `switch` に渡す）を
 * やめたので、同名のブランチを持つリモートが 2 つあっても曖昧にならない。
 */
function planSwitch(
  host: Host,
  session: RepositorySession,
  branch: string,
): { readonly kind: 'local' | 'track'; readonly name: string } {
  host.rejectLeadingDash('ブランチ名', branch);
  const isLocal = (name: string): boolean => session.branches.some((b) => !b.isRemote && b.shortName === name);

  if (isLocal(branch)) return { kind: 'local', name: branch };

  const remote = session.branches.find((b) => b.isRemote && b.shortName === branch);
  if (remote !== undefined) {
    // git が --track で付ける名前と同じ決め方（リモート名を落とす）。ブランチペインと同じ規則を使う
    const localName = localBranchNameOf(remote, session.remotes);
    return isLocal(localName) ? { kind: 'local', name: localName } : { kind: 'track', name: branch };
  }

  throw new HandlerError({ kind: 'internal', message: 'ブランチ「' + branch + '」がありません。' });
}

/** ブランチ（対応表 #3 / #12 / #14 / #16 / #35 / #47 / #51）。 */
export function branchHandlers(host: Host): Handlers<'branch'> {
  return {
    list: ({ session }) => host.session(session).branches,

    switch: async ({ session, name }, ctx) => {
      const plan = planSwitch(host, host.session(session), name);
      const ops = host.ops(session);
      const outcome =
        plan.kind === 'track'
          ? await ops.switchToRemoteBranch(plan.name, ctx.signal)
          : await ops.switchBranch(plan.name, ctx.signal);
      // 取り出し（#47）はローカル枝が増えるので、一覧も取り直して `revs.branches` が進む（効果表）
      return { revs: outcome.revs };
    },

    create: ({ session, name: rawName, startPoint: rawStart }, ctx) => {
      const name = rawName.trim();
      const startPoint = rawStart.trim();
      if (name.length === 0) {
        throw new HandlerError({ kind: 'internal', message: '新しいブランチ名を入力してください。' });
      }
      if (startPoint.length === 0) {
        throw new HandlerError({ kind: 'internal', message: 'ブランチ元を入力してください。' });
      }
      // renderer が自由に打てる 2 つの文字列。一覧照合はできない（まだ存在しないブランチ名を作る操作のため）ので、
      // 先頭 `-` だけ形で縛る。
      host.rejectLeadingDash('新しいブランチ名', name);
      host.rejectLeadingDash('ブランチ元', startPoint);
      return host.ops(session).createBranch(name, startPoint, ctx.signal);
    },

    merge: ({ session, name: rawName }, ctx) => {
      const name = rawName.trim();
      if (name.length === 0) {
        throw new HandlerError({ kind: 'internal', message: 'マージするブランチを指定してください。' });
      }
      // マージの右クリックメニューはローカルブランチにしか出さないので、ローカルの一覧と照合する（3-B）
      const known = host.knownLocalBranch(host.session(session), name);
      const ops = host.ops(session);
      ctx.requireConfirmed(SessionOperations.confirmationFor('merge'));
      return ops.mergeBranch(known, ctx.signal);
    },

    /*
     * 対応表 #16。ローカルだけが対象。一覧照合でリモート追跡ブランチの名前も弾く。
     * 確認を経ていれば -D。経ていなければ -d で打ち、未マージで断られたら確認に回す。
     */
    delete: async ({ session, name: rawName }, ctx) => {
      const name = rawName.trim();
      if (name.length === 0) {
        throw new HandlerError({ kind: 'internal', message: '削除するブランチを指定してください。' });
      }
      const target = host.session(session);
      const known = host.knownLocalBranch(target, name);
      if (target.snapshot?.head.branch === known) {
        throw new HandlerError({
          kind: 'internal',
          message: '現在のブランチは削除できません。先に別のブランチへ切り替えてください。',
        });
      }
      const ops = host.ops(session);
      if (ctx.confirmed) return ops.deleteBranch(known, true, ctx.signal);
      try {
        return await ops.deleteBranch(known, false, ctx.signal);
      } catch (err) {
        if (err instanceof BranchNotMergedError) {
          ctx.requireConfirmed(SessionOperations.confirmationFor('deleteBranch'));
        }
        throw err;
      }
    },

    /*
     * 対応表 #51: 試行中のマージを取り消す（Unity モード・Excel 差分モードの「マージをキャンセル」。決定 32・34）。
     * 解消の途中経過が消えるので確認必須（決定 16）。
     */
    abortMerge: ({ session }, ctx) => {
      const ops = host.ops(session);
      ctx.requireConfirmed(SessionOperations.confirmationFor('abortMerge'));
      return ops.abortMerge(ctx.signal);
    },
  };
}
