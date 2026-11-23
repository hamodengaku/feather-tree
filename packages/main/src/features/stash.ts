import {
  SessionOperations,
  describeStashMessageRejection,
  validateStashMessage,
  type StashEntry,
  type StashOutcome,
} from '@feathertree/core';
import type { StashEntryDto, StashResultDto } from '@feathertree/ipc';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import { toFileDiffDto } from './diff.js';
import type { Handlers } from './types.js';

/** stash の DTO への写し替え。git 層の StashEntry をそのままワイヤへ出さない。 */
function toStashDto(entry: StashEntry): StashEntryDto {
  return {
    index: entry.index,
    ref: entry.ref,
    oid: entry.oid,
    shortOid: entry.oid.slice(0, 7),
    authoredAt: entry.authoredAt,
    message: entry.message,
  };
}

function toResult(outcome: StashOutcome): StashResultDto {
  return { revs: outcome.revs, stashes: outcome.stashes.map(toStashDto) };
}

/**
 * stash（決定 31 / 対応表 #27〜#31、#45、#46）。
 *
 * 読み取りは oid、書き込みは番号（core が #28 で照合してから `stash@{n}` を組む）。
 * 参照の形（番号の範囲・oid が 16 進であること）は契約のスキーマが見ている。
 * **番号と oid が食い違っていないか**（別の stash を指していないか）は core が打つ直前に照合する。
 * 確認が要るのは破棄だけ（決定 16）。
 */
export function stashHandlers(host: Host): Handlers<'stash'> {
  return {
    list: async ({ session }, ctx) => (await host.session(session).listStashes(ctx.signal)).map(toStashDto),

    save: async ({ session, message }, ctx) => {
      const checked = validateStashMessage(message);
      if (!checked.ok) {
        throw new HandlerError({ kind: 'internal', message: describeStashMessageRejection(checked.reason) });
      }
      return toResult(await host.ops(session).saveStash(checked.value, ctx.signal));
    },

    apply: async ({ session, stash, drop }, ctx) => toResult(await host.ops(session).applyStash(stash, drop, ctx.signal)),

    drop: async ({ session, stash }, ctx) => {
      ctx.requireConfirmed(SessionOperations.confirmationFor('stashDrop'));
      return toResult(await host.ops(session).dropStash(stash, ctx.signal));
    },

    files: ({ session, stash }, ctx) => host.session(session).getStashFiles(stash.oid, ctx.signal),

    /*
     * #46。`-u` 付きで作られた stash（親が 3 つ。このアプリの #27 は常にそうなる）では、
     * 未追跡としてだけ入っているファイルが `<oid>^ <oid>` の diff に現れない（実測）。
     * そのときだけ第 3 親を相手に打ち直す。
     */
    diff: async ({ session, stash, path }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);

      let diff = await target.getStashDiff(stash.oid, path, false, ctx.signal);
      if (diff === null) {
        const entry = (await target.listStashes(ctx.signal)).find((s) => s.oid === stash.oid);
        if (entry !== undefined && entry.parents.length >= 3) {
          diff = await target.getStashDiff(stash.oid, path, true, ctx.signal);
        }
      }
      // stash から直接ステージすることはできないので hunkStageable は必ず false
      return diff === null ? null : toFileDiffDto(diff, false);
    },
  };
}
