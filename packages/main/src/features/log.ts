import type { Host } from '../host/host.js';
import { toFileDiffDto } from './diff.js';
import type { Handlers } from './types.js';

/**
 * 履歴（対応表 #20 / #21 / #36 / #50）。
 *
 * コミット id は一覧を持たない（ページングで渡した分しか main は知らない）ので、**形で縛る**
 * ——16 進 4〜64 文字だけを通すのは契約のスキーマ（`oid`）が行う。
 */
export function logHandlers(host: Host): Handlers<'log'> {
  return {
    getPage: ({ session, skip }, ctx) => host.session(session).getLogPage(skip, ctx.signal),

    headMessage: ({ session }, ctx) => host.session(session).getHeadMessage(ctx.signal),

    commitFiles: ({ session, oid }, ctx) => host.session(session).getCommitFiles(oid, ctx.signal),

    commitDiff: async ({ session, oid, path }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const diff = await target.getCommitDiff(oid, path, ctx.signal);
      // 過去のコミットからはステージできないので hunkStageable は必ず false
      return diff === null ? null : toFileDiffDto(diff, false);
    },
  };
}
