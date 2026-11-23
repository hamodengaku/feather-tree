import {
  describeIdentityRejection,
  repositorySettingsFor,
  validateIdentityValue,
  type AppSettings,
  type RepositorySession,
} from '@feathertree/core';
import { LAYOUT, PREFERENCES, parsePatch, type FieldMap, type ValuesOf } from '@feathertree/domain';
import type { RepositorySettingsDto, SettingsViewDto } from '@feathertree/ipc';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import { rememberSshKey } from '../host/repositories.js';
import { assertAbsolutePathSetting } from '../host/validation.js';
import type { Handlers } from './types.js';

/** renderer に返す設定の見え方（リポジトリ別の値は、タブごとに `repository` で取る）。 */
export function toSettingsView(settings: AppSettings): SettingsViewDto {
  return { preferences: settings.preferences, workspace: settings.workspace, internal: settings.internal };
}

/**
 * 更新の要求を、区分の定義で検査する。知らない項目・型の合わない値は、黙って捨てずに断る。
 * 設定の項目の定義（既定値・上下限）は domain の `settings/definitions.ts` にあり、ここには書かない。
 */
export function parseSettingsPatch<M extends FieldMap>(fields: M, raw: unknown): Partial<ValuesOf<M>> {
  const parsed = parsePatch(fields, raw);
  if (parsed.ok) return parsed.patch;
  throw new HandlerError({
    kind: 'invalid-input',
    message: '設定の指定が不正です。',
    detail: parsed.reason === 'unknown-key' ? '知らない項目: ' + parsed.key : '値が不正な項目: ' + parsed.key,
  });
}

/** 好みを書き換える。`gitPath` が変わったら git を探し直す。 */
export async function applyPreferences(host: Host, raw: unknown): Promise<void> {
  const { deps } = host;
  const patch = parseSettingsPatch(PREFERENCES, raw);
  // 絶対パスかどうかは OS の規則に依るので、定義ではなくここで見る
  assertAbsolutePathSetting('git.exe のパス', patch.gitPath);
  const before = deps.settings.current.preferences;
  const after = await deps.settings.updatePreferences(patch);
  if (after.gitPath !== before.gitPath) await deps.reloadGit();
  deps.afterPreferencesChange(before, after);
}

/**
 * 好みと、設定画面から触るリポジトリ別の値（SSH 鍵・ブランチペインの展開・コミット情報）。
 *
 * レイアウト（寸法・モード）は別の機能（layout.ts）。好みの検証と保存を通さない。
 */
export function settingsHandlers(host: Host): Handlers<'settings'> {
  const { deps } = host;
  const repositoryOf = (target: RepositorySession): RepositorySettingsDto =>
    repositorySettingsFor(deps.settings.current, target.root);

  return {
    get: () => toSettingsView(deps.settings.current),

    update: async ({ patch }) => {
      await applyPreferences(host, patch);
      return toSettingsView(deps.settings.current);
    },

    pickFile: ({ kind }) => deps.pickFile(kind),

    repository: ({ session }) => repositoryOf(host.session(session)),

    /*
     * そのリポジトリで使う SSH 鍵（決定 13 の 2026-09-19 改定 2）。
     * 鍵の登録先はセッションのルートなので、renderer はリポジトリのパスを送らない。
     * git は動かさない——次にこのリポジトリで git を実行するときから効く。
     */
    setSshKey: async ({ session, keyPath }) => {
      const target = host.session(session);
      assertAbsolutePathSetting('SSH 秘密鍵のパス', keyPath);
      await rememberSshKey(deps, target.root, keyPath);
      return repositoryOf(target);
    },

    /** ブランチペインで展開中のフォルダ。リポジトリごとに覚える。 */
    setBranchExpanded: async ({ session, expanded }) => {
      const target = host.session(session);
      await deps.settings.updateRepository(target.root, { branchExpanded: expanded });
      return repositoryOf(target);
    },

    getIdentity: ({ session }) => host.session(session).getCommitIdentity(),

    /*
     * 対応表 #44。値の検証は**ここが実質の唯一の防壁**（git config の値は位置引数で、
     * fetch / push のような `--` による守りが効かない。docs/02-git-command-map.md #42〜#44）。
     * 検証に落ちたら git を 1 本も起動せずに返す。
     *
     * 空文字は拒否する。ローカルの設定を消すと全体設定の値に黙って戻るためで、
     * 削除したい人にはターミナルのコマンドを案内する（決定 13 の追記）。
     */
    setIdentity: async ({ session, name, email }, ctx) => {
      const target = host.session(session);
      const patch: { name?: string; email?: string } = {};

      for (const [key, label, raw] of [
        ['name', '名前', name],
        ['email', 'メールアドレス', email],
      ] as const) {
        if (raw === null) continue;
        const checked = validateIdentityValue(raw);
        if (!checked.ok) {
          throw new HandlerError({
            kind: 'internal',
            message: describeIdentityRejection(label, checked.reason),
          });
        }
        patch[key] = checked.value;
      }

      await target.setLocalCommitIdentity(patch, ctx.signal);
      return null;
    },
  };
}

/**
 * レイアウト（モード・畳みの状態・寸法）。**renderer のもの**で、main は中身を解釈しない
 * （表にある項目と範囲だけを受け付けて保存し、次の起動で返す。docs/08-refactor-plan.md 4.9）。
 *
 * 好みと分けてあるので、分割線のドラッグが好みの検証・git の探し直し・タイトルバーの塗り直しを通らない。
 */
export function layoutHandlers(host: Host): Handlers<'layout'> {
  const { deps } = host;
  return {
    get: () => deps.settings.layout,
    update: ({ patch }) => deps.settings.updateLayout(parseSettingsPatch(LAYOUT, patch)),
  };
}
