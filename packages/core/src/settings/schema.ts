import { isAbsolute } from 'node:path';
import {
  DEFAULT_INTERNAL,
  DEFAULT_LAYOUT,
  DEFAULT_PREFERENCES,
  DEFAULT_REPOSITORY_SETTINGS,
  DEFAULT_WORKSPACE,
  INTERNAL,
  LAYOUT,
  MAX_REPOSITORY_ENTRIES,
  PREFERENCES,
  REPOSITORY,
  WORKSPACE,
  normalizeWith,
  repoKey,
  type InternalRecord,
  type Layout,
  type Preferences,
  type RepositorySettings,
  type Workspace,
} from '@feathertree/domain';

/*
 * 設定の保存の形（docs/08-refactor-plan.md 4.9、決定 35 の ④）。
 *
 * 項目の定義（既定値・上下限・正規化）は domain の `settings/definitions.ts` にある。ここは
 * 「ファイルにどう並べるか」「OS の規則に依る検査（絶対パス）」「旧い形式からの移し替え」だけを持つ。
 *
 *   settings.json … { version: 2, preferences, workspace, repositories, internal }
 *   layout.json   … { version: 1, viewMode, 寸法… }（renderer のもの。main は表の範囲に収めて保存するだけ）
 *
 * 2026-11-22 までは 1 つの平たい `settings.json` だった。起動時に 1 度だけ移す（`migrateLegacySettings`）。
 */

export type {
  InternalRecord,
  Layout,
  Preferences,
  RefocusUpdateMode,
  RepositorySettings,
  ThemeName,
  ViewMode,
  Workspace,
} from '@feathertree/domain';

/** settings.json の中身。 */
export interface AppSettings {
  readonly preferences: Preferences;
  readonly workspace: Workspace;
  /** リポジトリ別の値。**鍵は `repoKey(root)`**（区切りと大文字小文字を吸収したルート）。 */
  readonly repositories: Readonly<Record<string, RepositorySettings>>;
  readonly internal: InternalRecord;
}

export const SETTINGS_VERSION = 2;
export const LAYOUT_VERSION = 1;

export const DEFAULT_SETTINGS: AppSettings = {
  preferences: DEFAULT_PREFERENCES,
  workspace: DEFAULT_WORKSPACE,
  repositories: {},
  internal: DEFAULT_INTERNAL,
};

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

/**
 * リポジトリ別の値 1 件。SSH 鍵は絶対パスでなければ捨てる。
 *
 * 相対パス・bare 名を弾くのは、そのまま ssh の引数になるため（Windows の libuv は相対パスを cwd＝リポジトリの
 * ルートから先に探すので、リポジトリ内に置かれた同名のファイルを掴む余地が生まれる）。
 */
export function normalizeRepositorySettings(raw: unknown): RepositorySettings {
  const value = normalizeWith(REPOSITORY, raw);
  if (value.sshKeyPath !== null && !isAbsolute(value.sshKeyPath)) return { ...value, sshKeyPath: null };
  return value;
}

/** 既定値と同じ（＝覚えておくものが無い）か。そういう項目は辞書に残さない。 */
function isDefaultRepository(value: RepositorySettings): boolean {
  return value.sshKeyPath === DEFAULT_REPOSITORY_SETTINGS.sshKeyPath && value.branchExpanded.length === 0;
}

function normalizeRepositories(raw: unknown): Readonly<Record<string, RepositorySettings>> {
  const out: Record<string, RepositorySettings> = {};
  if (!isRecord(raw)) return out;
  let kept = 0;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (kept >= MAX_REPOSITORY_ENTRIES) break;
    // 鍵は絶対パスを正規化したもの。相対パス・空の鍵は捨てる
    if (rawKey.length === 0 || !isAbsolute(rawKey)) continue;
    const value = normalizeRepositorySettings(rawValue);
    if (isDefaultRepository(value)) continue;
    out[repoKey(rawKey)] = value;
    kept += 1;
  }
  return out;
}

/**
 * settings.json（新しい形）を読む。設定ファイルは人間が手で編集しうるし、古いバージョンの残骸も入る。
 * 未知・不正な値は既定値で埋めて、必ず有効な設定を返す（起動を止めない）。
 *
 * `gitPath` は絶対パスを強制しない——既に相対パスを書いている利用者の設定を、更新しただけで黙って
 * null（自動探索）へ落とさないため。新しく保存される値は main が絶対パスを要求する。
 */
export function normalizeSettings(raw: unknown): AppSettings {
  if (!isRecord(raw)) return DEFAULT_SETTINGS;
  return {
    preferences: normalizeWith(PREFERENCES, raw['preferences']),
    workspace: normalizeWith(WORKSPACE, raw['workspace']),
    repositories: normalizeRepositories(raw['repositories']),
    internal: normalizeWith(INTERNAL, raw['internal']),
  };
}

export function serializeSettings(settings: AppSettings): Record<string, unknown> {
  return { version: SETTINGS_VERSION, ...settings };
}

/** layout.json を読む。寸法は表の範囲に収める。 */
export function normalizeLayout(raw: unknown): Layout {
  return normalizeWith(LAYOUT, raw);
}

export function serializeLayout(layout: Layout): Record<string, unknown> {
  return { version: LAYOUT_VERSION, ...layout };
}

/** そのリポジトリの値。覚えていなければ既定値。 */
export function repositorySettingsFor(settings: AppSettings, root: string): RepositorySettings {
  return settings.repositories[repoKey(root)] ?? DEFAULT_REPOSITORY_SETTINGS;
}

/** リポジトリ別の値を書き換えた設定を返す。既定値と同じになった項目は辞書から外す。 */
export function withRepositorySettings(
  settings: AppSettings,
  root: string,
  patch: Partial<RepositorySettings>,
): AppSettings {
  const key = repoKey(root);
  const next = normalizeRepositorySettings({ ...repositorySettingsFor(settings, root), ...patch });
  const repositories: Record<string, RepositorySettings> = { ...settings.repositories };
  if (isDefaultRepository(next)) delete repositories[key];
  else repositories[key] = next;
  return { ...settings, repositories };
}

/* ------------------------------------------------------------------ 旧い形式からの移し替え */

/**
 * 旧い形式（平たい 1 ファイル）か。新しい形式は `version` を持つ。
 * 中身が空・壊れているものは旧い形式とは見なさない（既定値で始める）。
 */
export function isLegacySettings(raw: unknown): boolean {
  return isRecord(raw) && raw['version'] === undefined && Object.keys(raw).length > 0;
}

/**
 * 旧い平たい設定を、新しい 2 つの入れ物へ移す。**値は変えない**（範囲に収めるのは今までと同じ規則）。
 *
 *  - 好み・ワークスペース・内部の記録 … 同じ名前の項目をそのまま
 *  - レイアウト … `paneWidths.left / center / centerRatio` は `branchPaneWidth / centerWidth / centerRatio` へ。
 *    ほかの寸法と `viewMode`・畳みの状態は同じ名前
 *  - リポジトリ別 … `sshKeyPaths`（ルート → 鍵）と `branchExpanded`（ルート → 展開中のフォルダ）を、
 *    正規化したルートを鍵にした 1 つの辞書へまとめる
 */
export function migrateLegacySettings(raw: unknown): { readonly settings: AppSettings; readonly layout: Layout } {
  const old = isRecord(raw) ? raw : {};
  const panes = isRecord(old['paneWidths']) ? old['paneWidths'] : {};

  const repositories: Record<string, unknown> = {};
  const entryOf = (root: string): Record<string, unknown> => {
    const existing = repositories[root];
    if (isRecord(existing)) return existing;
    const created: Record<string, unknown> = {};
    repositories[root] = created;
    return created;
  };
  if (isRecord(old['sshKeyPaths'])) {
    for (const [root, key] of Object.entries(old['sshKeyPaths'])) entryOf(root)['sshKeyPath'] = key;
  }
  if (isRecord(old['branchExpanded'])) {
    for (const [root, expanded] of Object.entries(old['branchExpanded'])) entryOf(root)['branchExpanded'] = expanded;
  }

  return {
    settings: normalizeSettings({ preferences: old, workspace: old, repositories, internal: old }),
    layout: normalizeLayout({
      ...old,
      branchPaneWidth: panes['left'],
      centerWidth: panes['center'],
      centerRatio: panes['centerRatio'],
    }),
  };
}

export { DEFAULT_LAYOUT };
