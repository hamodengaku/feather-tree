import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/** ページで一度に返す最大件数。renderer が巨大な要求を投げても抑える。 */
const MAX_PAGE_LIMIT = 1000;

/**
 * 変更一覧。main のスナップショットを切り出すだけで、git は走らない
 * （「パスの束を IPC で往復させない」。docs/01-architecture.md 6 章）。
 */
export function statusHandlers(host: Host): Handlers<'status'> {
  return {
    getSummary: ({ session }) => {
      const target = host.session(session);
      const summary = target.getStatusSummary();
      return {
        seq: target.revisions.status,
        revs: target.revisions,
        counts: summary.counts,
        head: target.snapshot?.head ?? null,
        hasSnapshot: summary.hasSnapshot,
      };
    },

    getPage: ({ session, offset, limit, filter }) => {
      const target = host.session(session);
      const page = target.getStatusPage(offset, Math.min(limit, MAX_PAGE_LIMIT), filter);
      return {
        seq: target.revisions.status,
        offset: page.offset,
        entries: page.entries,
        filteredTotal: page.filteredTotal,
      };
    },
  };
}
