import { toCommandLogEntryDto } from './commandLogDto.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/** main が保持する実行ログの件数（CommandLog の既定の容量）。 */
const MAX_LOG_ENTRIES = 500;

/** 実行ログ（決定 16 の「確認を減らす代わりに、何を実行したかを完全に見せる」）。 */
export function diagnosticsHandlers(host: Host): Handlers<'diagnostics'> {
  return {
    commandLog: ({ limit }) =>
      host.deps
        .commandLog()
        .recent(Math.min(limit, MAX_LOG_ENTRIES))
        .map(toCommandLogEntryDto),
  };
}
