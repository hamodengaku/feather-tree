import type { UpdateStateDto } from '@feathertree/ipc';
import type { Host } from '../host/host.js';
import {
  autoCheckIfDue,
  buildReleasePageUrl,
  checkNow,
  isValidReleasePageUrl,
  type UpdateCheckResult,
} from '../updateCheck.js';
import type { Handlers } from './types.js';

/**
 * 更新通知（決定 29）。
 *
 * 状態（直近の結果・通知中の版の検証済み tag）はこの機能の中だけに置く
 * （他の機能から触られる理由が無いものを共有の状態に混ぜない）。
 *
 * 以前は「登録のファイルが編集中で触れない」という理由で、この機能だけが窓口を迂回して
 * 自前で登録していた。契約が機能ごとに分かれたので、他の機能と同じ形に戻した。
 */
export function updateFeature(host: Host): {
  readonly handlers: Handlers<'update'>;
  /**
   * 起動時の自動確認。決定 28 の起動を遅らせないため、本体ウィンドウの表示後に（数秒待ってから）呼ぶ。
   * renderer からは呼べない（契約に載せていない）。
   */
  runStartupCheck(): Promise<void>;
} {
  const { deps } = host;

  /** 直近の確認結果。renderer が起動直後で購読前でも getState で取り直せるようにする。 */
  let last: UpdateCheckResult | null = null;
  /**
   * openReleasePage が使う tag。**必ず検証を通ったものだけ**を入れる
   * （`UpdateCheckResult.tag` は既に検証済みだが、「通知中の新版が無ければ null」という条件もここで持つ）。
   */
  let validatedTag: string | null = null;

  const apply = (result: UpdateCheckResult): void => {
    last = result;
    validatedTag = result.outcome === 'new-version' ? result.tag : null;
    if (result.outcome === 'new-version' && result.version !== null) {
      deps.emit('updateAvailable', { version: result.version });
    }
  };

  const state = (): UpdateStateDto => ({
    outcome: last?.outcome ?? 'unknown',
    version: last?.outcome === 'new-version' ? last.version : null,
  });

  return {
    handlers: {
      getState: () => state(),

      checkNow: async () => {
        apply(await checkNow(deps.update));
        return state();
      },

      openReleasePage: async () => {
        // 通知中の新版が無ければ何もしない（renderer からは tag も URL も受け取らない）
        if (validatedTag === null) return null;
        const url = buildReleasePageUrl(validatedTag);
        // openExternal に渡す直前の再検証（決定 29）。ここで弾かれるのは実装上の事故だけのはず
        if (url === null || !isValidReleasePageUrl(url)) return null;
        await deps.update.openExternal(url);
        return null;
      },

      dismiss: async () => {
        if (last?.outcome !== 'new-version' || last.version === null) return null;
        await deps.settings.updateInternal({ dismissedUpdateVersion: last.version });
        return null;
      },
    },

    runStartupCheck: async () => {
      const result = await autoCheckIfDue(deps.update);
      // 間引きでスキップしたときは何もしない（last は未確認のまま残る）
      if (result !== null) apply(result);
    },
  };
}
