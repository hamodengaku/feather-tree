import { join } from 'node:path';
import {
  AppSettingsStore,
  CommandLog,
  SessionManager,
  localDocuments,
  type AppSettings,
  type GitVersionCheck,
  type Layout,
} from '@feathertree/core';
import type { Bridge, FtErrorDto, Result } from '@feathertree/ipc';
import { GIT_PATH } from '@feathertree/testkit';
import { createHost, type AppHost } from '../src/host/createHost.js';
import type { HostDeps } from '../src/host/host.js';
import { sessionChangeNotifier } from '../src/host/notifications.js';
import { updateCheckSettingsOf } from '../src/updateCheck.js';

/*
 * main の窓口を、Electron を起動せずに組み立てるテスト用の土台（docs/08-refactor-plan.md 4.11）。
 *
 * テストは `api`（契約どおりの橋）を呼ぶ。renderer が呼ぶのと同じ形・同じ道（形の検査 → 確認 → ハンドラ → Result）を
 * 通るので、ここを通れば縦の流れが通る。Electron に触る所（ダイアログ・シェル・通知）だけを偽物にしてある。
 */

/** 実環境に合わせた既定の git のバージョン。 */
export const GIT_2_40: GitVersionCheck = {
  version: { raw: 'git version 2.40.0', major: 2, minor: 40, patch: 0 },
  supported: true,
  warning: null,
};

/** ssh の解決結果（実在しなくてよい。設定の読み書きしか見ないため）。 */
export const SSH_PATH = 'C:' + String.fromCharCode(92) + 'ssh.exe';

export interface TestHost {
  readonly host: AppHost;
  /** 契約どおりの橋。`await api.stash.drop({ session, stash })` のように呼ぶ。 */
  readonly api: Bridge;
  readonly commandLog: CommandLog;
  /** 設定の入れ物（メモリ上。ファイルは作らない）。テストから直接書き換えるときに使う。 */
  readonly store: AppSettingsStore;
  /** いまの設定（好み・ワークスペース・リポジトリ別・内部の記録）。 */
  readonly settings: AppSettings;
  /** いまのレイアウト。 */
  readonly layout: Layout;
  /** フォルダ選択ダイアログの答え。 */
  pickResult: string | null;
  /** ファイル選択ダイアログの答え（設定画面の git.exe / SSH 鍵）。 */
  pickFileResult: string | null;
  /** 起動時に 1 回だけ取る git のバージョン（対応表 #32）。 */
  gitVersion: GitVersionCheck | null;
  /** 「開く」に渡ったパス。 */
  readonly opened: string[];
  readonly shownInFolder: string[];
  /** 「開く」の失敗を装う文字列（空なら成功）。 */
  openPathFailure: string;
  readonly launched: { exe: string; args: string[]; cwd: string }[];
  /** ターミナルの解決結果を差し替える。null なら「開けるものが無い」。 */
  terminal: { exe: string; args: readonly string[] } | null;
  /** renderer へ送ったつもりの通知（古い順）。 */
  readonly events: { name: string; payload: unknown }[];
  /** 通知を受け取るたびに呼ぶ（中止の検証など）。 */
  onEvent: (name: string, payload: unknown) => void;
  /** ダイアログを通さずにリポジトリを開く（フォルダ選択の答えを差し替えて 1 段目 → 2 段目）。セッション id を返す。 */
  open(dir: string): Promise<string>;
}

export interface TestHostOptions {
  /** セッション管理を作らない（git が見つからない環境の再現）。 */
  readonly noGit?: boolean;
  /** 既定の偽物を差し替える。 */
  readonly deps?: Partial<HostDeps>;
}

/**
 * @param workDir 一時ファイルの置き場にするフォルダ（使い捨てリポジトリの中でよい）。
 */
export function createTestHost(workDir: string, options: TestHostOptions = {}): TestHost {
  const commandLog = new CommandLog();
  /*
   * 設定はメモリ上に置く。workDir は使い捨てリポジトリの中なので、設定のファイルを作ると
   * そのリポジトリの未追跡ファイルとして status に出てしまう。
   */
  const files = new Map<string, unknown>();
  const store = new AppSettingsStore(
    { settings: 'memory:settings.json', layout: 'memory:layout.json' },
    {
      read: (path) => Promise.resolve(files.get(path)),
      write: (path, value) => {
        files.set(path, JSON.parse(JSON.stringify(value)) as unknown);
        return Promise.resolve();
      },
    },
  );
  // セッション管理は deps より先に作るので、通知の口は後から差す
  let notifySessionChange: ReturnType<typeof sessionChangeNotifier> = () => undefined;
  const sessions =
    options.noGit === true
      ? null
      : new SessionManager({
          gitPath: GIT_PATH,
          sshPath: SSH_PATH,
          tempDir: join(workDir, '.ft-tmp'),
          commandLog,
          settings: () => store.current,
          openDocument: localDocuments,
          // アプリ本体（index.ts）と同じ配線。通知は state.events に溜まる
          onSessionChange: (sessionId, change) => notifySessionChange(sessionId, change),
        });

  const state: TestHost = {
    host: undefined as unknown as AppHost,
    api: undefined as unknown as Bridge,
    commandLog,
    store,
    get settings() {
      return store.current;
    },
    get layout() {
      return store.layout;
    },
    pickResult: workDir,
    pickFileResult: null,
    gitVersion: GIT_2_40,
    opened: [],
    shownInFolder: [],
    openPathFailure: '',
    launched: [],
    terminal: { exe: 'wt.exe', args: [] },
    events: [],
    onEvent: () => undefined,
    async open(dir) {
      state.pickResult = dir;
      const created = unwrap(await state.api.session.pickAndCreate());
      if (created === null) throw new Error('フォルダ選択がキャンセルされました');
      unwrap(await state.api.session.load({ session: created.id }));
      return created.id;
    },
  };

  const deps: HostDeps = {
    appInfo: () => ({
      appVersion: '0.0.0',
      electronVersion: '44',
      chromeVersion: '144',
      nodeVersion: '24',
      userDataDir: workDir,
      isPackaged: false,
    }),
    git: () => (sessions === null ? null : { gitPath: GIT_PATH, source: 'path' }),
    gitVersion: () => state.gitVersion,
    sshPath: () => SSH_PATH,
    settings: store,
    afterPreferencesChange: () => undefined,
    reloadGit: () => Promise.resolve(),
    sessions: () => sessions,
    commandLog: () => commandLog,
    pickDirectory: () => Promise.resolve(state.pickResult),
    pickFile: () => Promise.resolve(state.pickFileResult),
    emit: (name, payload) => {
      state.events.push({ name, payload });
      state.onEvent(name, payload);
    },
    openPath: (absolutePath) => {
      state.opened.push(absolutePath);
      return Promise.resolve(state.openPathFailure);
    },
    showItemInFolder: (absolutePath) => {
      state.shownInFolder.push(absolutePath);
    },
    resolveTerminal: () => Promise.resolve(state.terminal),
    launchTerminal: (launch, cwd) => {
      state.launched.push({ exe: launch.exe, args: [...launch.args], cwd });
    },
    update: {
      fetchRelease: () => Promise.resolve(null),
      currentVersion: () => '0.0.0',
      now: () => Date.now(),
      getSettings: () => updateCheckSettingsOf(store.current),
      setLastCheckedAt: async (at) => {
        await store.updateInternal({ lastUpdateCheckAt: at });
      },
      openExternal: () => Promise.resolve(),
    },
    ...options.deps,
  };

  notifySessionChange = sessionChangeNotifier(deps.emit);
  const host = createHost(deps);
  (state as { host: AppHost }).host = host;
  (state as { api: Bridge }).api = host.api;
  return state;
}

/** 成功した結果の中身を取り出す。失敗していたら、種別と文言つきで投げる（テストを落とす）。 */
export function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  const { kind, message, detail } = result.error;
  throw new Error(`呼び出しが失敗しました [${kind}] ${message}${detail === undefined ? '' : ' / ' + detail}`);
}

/** 失敗した結果のエラーを取り出す。成功していたら投げる（テストを落とす）。 */
export function failure(result: Result<unknown>): FtErrorDto {
  if (!result.ok) return result.error;
  throw new Error('失敗するはずの呼び出しが成功しました: ' + JSON.stringify(result.value));
}

/**
 * 確認つきで断られた呼び出しを、承認して続きを実行する（renderer が確認ダイアログで「実行」を押したのと同じ）。
 * 断られなかった（確認が要らなかった）なら、最初の結果をそのまま返す。
 */
export async function confirmed<T>(api: Bridge, call: Promise<Result<T>>): Promise<Result<T>> {
  const first = await call;
  if (first.ok) return first;
  const token = first.error.kind === 'needs-confirmation' ? first.error.confirmation?.token : undefined;
  if (token === undefined) return first;
  return (await api.confirm(token)) as Result<T>;
}
