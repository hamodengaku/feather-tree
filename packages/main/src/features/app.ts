import { gitInstallGuide } from '@feathertree/core';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/** アプリと環境。git は動かない（main が解決済みの情報を返すだけ）。 */
export function appHandlers(host: Host): Handlers<'app'> {
  const { deps } = host;
  return {
    getInfo: () => deps.appInfo(),

    getEnvironment: () => {
      const git = deps.git();
      const version = deps.gitVersion();
      return {
        gitPath: git?.gitPath ?? null,
        gitSource: git?.source ?? null,
        gitVersion: version?.version.raw ?? null,
        sshPath: deps.sshPath(),
        warning:
          git === null
            ? 'git が見つかりませんでした。' + gitInstallGuide().orConfigure
            : (version?.warning ?? null),
      };
    },
  };
}
