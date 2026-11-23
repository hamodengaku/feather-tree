import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/**
 * リモート（対応表 #4 / #22〜#25）。確認は要らない（決定 16）。
 * 名前は必ず main 側の一覧と照合してから git へ渡す。
 */
export function remoteHandlers(host: Host): Handlers<'remote'> {
  return {
    list: ({ session }) => host.session(session).remotes,

    fetch: ({ session, remote }, ctx) =>
      host.ops(session).fetch(host.knownRemote(host.session(session), remote), ctx.signal),

    pull: ({ session }, ctx) => host.ops(session).pull(ctx.signal),

    push: ({ session, remote, branch, setUpstream }, ctx) => {
      const target = host.session(session);
      return host
        .ops(session)
        .push(host.knownRemote(target, remote), host.knownLocalBranch(target, branch), setUpstream, ctx.signal);
    },
  };
}
