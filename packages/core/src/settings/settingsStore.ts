import { SerialQueue, readJsonFile, writeJsonFile } from '@feathertree/base-core';
import {
  INTERNAL,
  LAYOUT,
  MAX_RECENT_REPOSITORIES,
  PREFERENCES,
  WORKSPACE,
  normalizeWith,
  type InternalRecord,
  type Layout,
  type Preferences,
  type RepositorySettings,
  type Workspace,
} from '@feathertree/domain';
import {
  DEFAULT_LAYOUT,
  DEFAULT_SETTINGS,
  isLegacySettings,
  migrateLegacySettings,
  normalizeLayout,
  normalizeSettings,
  serializeLayout,
  serializeSettings,
  withRepositorySettings,
  type AppSettings,
} from './schema.js';

/** 保存の下回り。既定は JSON ファイル。テストはメモリ上の入れ物に差し替える。 */
export interface SettingsIo {
  /** 読めなければ undefined。 */
  read(path: string): Promise<unknown>;
  write(path: string, value: unknown): Promise<void>;
}

const FILE_IO: SettingsIo = { read: readJsonFile, write: writeJsonFile };

export interface SettingsPaths {
  /** 好み・ワークスペース・リポジトリ別・内部の記録。 */
  readonly settings: string;
  /** レイアウト（renderer のもの）。 */
  readonly layout: string;
}

/**
 * FeatherTree の設定ストア（docs/08-refactor-plan.md 4.9）。
 *
 * - 保存先は外から受け取る（ポータブル判定や userData の解決は main の責務。core は electron を知らない）
 * - **更新は区分ごと・項目単位。** 浅いマージで全体を書き換える口は無い（以前は、入れ子の項目を 1 つ変えるのに
 *   呼び出し側が周りの項目も一緒に送る必要があった）
 * - 書き込みは 1 つずつ順に行う（重なった保存が一時ファイルを取り合わない）
 * - 旧い形式（平たい 1 ファイル）は、読み込みのときに 1 度だけ新しい 2 ファイルへ移す
 *
 * 値の検査はここでもう一度行う（項目の定義で正規化する）。呼び出し側の検査をすり抜けた値が
 * そのままファイルに残ることは無い。
 */
export class AppSettingsStore {
  readonly #paths: SettingsPaths;
  readonly #io: SettingsIo;
  readonly #writes = new SerialQueue();
  #settings: AppSettings = DEFAULT_SETTINGS;
  #layout: Layout = DEFAULT_LAYOUT;
  #loaded = false;

  constructor(paths: SettingsPaths, io: SettingsIo = FILE_IO) {
    this.#paths = paths;
    this.#io = io;
  }

  get paths(): SettingsPaths {
    return this.#paths;
  }

  get current(): AppSettings {
    return this.#settings;
  }

  get layout(): Layout {
    return this.#layout;
  }

  /**
   * 2 つのファイルを読む。未作成・壊れた JSON はどちらも既定値で続行する（起動を止めない）。
   * settings.json が旧い形式なら、ここで新しい形式へ移して書き戻す。
   */
  async load(): Promise<AppSettings> {
    const [rawSettings, rawLayout] = await Promise.all([
      this.#io.read(this.#paths.settings),
      this.#io.read(this.#paths.layout),
    ]);

    if (isLegacySettings(rawSettings)) {
      const migrated = migrateLegacySettings(rawSettings);
      this.#settings = migrated.settings;
      // レイアウトのファイルが既にあるなら、そちらが新しい（移行の途中で止まった場合など）
      this.#layout = rawLayout === undefined ? migrated.layout : normalizeLayout(rawLayout);
      this.#loaded = true;
      /*
       * 書き戻しに失敗しても起動は続ける（読み取り専用の場所に置かれている場合など）。
       * そのときは次の起動でもう一度移すだけで、値は失われない。
       */
      await this.#persistLayout().catch(() => undefined);
      await this.#persistSettings().catch(() => undefined);
      return this.#settings;
    }

    this.#settings = normalizeSettings(rawSettings);
    this.#layout = normalizeLayout(rawLayout);
    this.#loaded = true;
    return this.#settings;
  }

  /** 好みを書き換える。載っている項目だけが変わる。 */
  async updatePreferences(patch: Partial<Preferences>): Promise<Preferences> {
    await this.#ready();
    this.#settings = {
      ...this.#settings,
      preferences: normalizeWith(PREFERENCES, { ...this.#settings.preferences, ...patch }),
    };
    await this.#persistSettings();
    return this.#settings.preferences;
  }

  /**
   * レイアウトを書き換える。寸法は表の範囲に収める（renderer から来た値は信頼しない）。
   * main は中身を解釈しない——保存して、次の起動で返すだけ。
   */
  async updateLayout(patch: Partial<Layout>): Promise<Layout> {
    await this.#ready();
    this.#layout = normalizeWith(LAYOUT, { ...this.#layout, ...patch });
    await this.#persistLayout();
    return this.#layout;
  }

  async updateWorkspace(patch: Partial<Workspace>): Promise<Workspace> {
    await this.#ready();
    this.#settings = {
      ...this.#settings,
      workspace: normalizeWith(WORKSPACE, { ...this.#settings.workspace, ...patch }),
    };
    await this.#persistSettings();
    return this.#settings.workspace;
  }

  /** そのリポジトリの値を書き換える。**他のリポジトリの値には触らない。** */
  async updateRepository(root: string, patch: Partial<RepositorySettings>): Promise<AppSettings> {
    await this.#ready();
    this.#settings = withRepositorySettings(this.#settings, root, patch);
    await this.#persistSettings();
    return this.#settings;
  }

  async updateInternal(patch: Partial<InternalRecord>): Promise<InternalRecord> {
    await this.#ready();
    this.#settings = {
      ...this.#settings,
      internal: normalizeWith(INTERNAL, { ...this.#settings.internal, ...patch }),
    };
    await this.#persistSettings();
    return this.#settings.internal;
  }

  /** 最近開いたリポジトリの先頭へ移す。 */
  async touchRepository(root: string): Promise<Workspace> {
    const rest = this.#settings.workspace.recentRepositories.filter((r) => r !== root);
    return this.updateWorkspace({ recentRepositories: [root, ...rest].slice(0, MAX_RECENT_REPOSITORIES) });
  }

  async #ready(): Promise<void> {
    if (!this.#loaded) await this.load();
  }

  #persistSettings(): Promise<void> {
    // 列に入った時点の値ではなく、書く時点の最新を書く（続けて頼まれた更新を 1 回ぶん余計に書くだけで、順番は崩れない）
    return this.#writes.run(() => this.#io.write(this.#paths.settings, serializeSettings(this.#settings)));
  }

  #persistLayout(): Promise<void> {
    return this.#writes.run(() => this.#io.write(this.#paths.layout, serializeLayout(this.#layout)));
  }
}

export { DEFAULT_SETTINGS };
