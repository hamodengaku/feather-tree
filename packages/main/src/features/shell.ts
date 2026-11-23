import { basename } from 'node:path';
import { OPEN_EXECUTABLE_CONFIRMATION, isExecutableFileName } from '@feathertree/core';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/**
 * OS との橋渡し（git ではないもの）。
 *
 * パスは**実体パス**でもリポジトリ配下であることを確かめる（`host.realInRoot`）。
 * OS のファイルシステムをそのまま辿る API なので、ジャンクション越しに外を指されると素通りしてしまう。
 */
export function shellHandlers(host: Host): Handlers<'shell'> {
  const { deps } = host;
  return {
    openPath: async ({ session, path }, ctx) => {
      const absolute = await host.realInRoot(host.session(session), path);
      /*
       * 実行されうる拡張子（脆弱性診断 §5）だけ確認を強制する。実体パスの検証の**後**に見るのは、
       * ジャンクション越しに実体の拡張子を詐称されないようにするため（文字列上のパスではなく
       * 実体パスの basename を見る）。これは DestructiveAction ではない（git 操作ではないため別枠。決定 16 の例外）。
       */
      if (isExecutableFileName(basename(absolute))) ctx.requireConfirmation(OPEN_EXECUTABLE_CONFIRMATION);

      const failure = await deps.openPath(absolute);
      // openPath は throw せずエラー文字列を返す（ファイルが無いときなど）
      if (failure.length > 0) {
        throw new HandlerError({ kind: 'not-found', message: 'ファイルを開けませんでした。', detail: failure });
      }
      return null;
    },

    showInFolder: async ({ session, path }) => {
      deps.showItemInFolder(await host.realInRoot(host.session(session), path));
      return null;
    },

    /*
     * リポジトリをターミナルで開く（決定 26）。
     * renderer からはセッション id しか来ない。開く場所も実行ファイルもここで決める。
     */
    openTerminal: async ({ session }) => {
      const target = host.session(session);
      const launch = await deps.resolveTerminal(target.root);
      if (launch === null) {
        throw new HandlerError({
          kind: 'git-not-found',
          message: 'git を実行できるターミナルが見つかりません。',
          detail: 'git.exe が PATH に無く、Git Bash も見つかりませんでした。',
        });
      }
      deps.launchTerminal(launch, target.root);
      return null;
    },
  };
}
