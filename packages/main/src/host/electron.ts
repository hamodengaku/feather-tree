import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { app, dialog, net, shell, type BrowserWindow } from 'electron';
import { eventChannelOf } from '@feathertree/base-contract';
import { applyTitleBarOverlay, createWindowSender, registerDispatcher } from '@feathertree/base-electron';
import { locateTerminal } from '@feathertree/core';
import type { AppContext } from '../appContext.js';
import { fetchLatestReleaseJson, updateCheckSettingsOf } from '../updateCheck.js';
import { chromeFor } from '../windowChrome.js';
import { createHost, type AppHost } from './createHost.js';
import type { Emit, HostDeps } from './host.js';

const USER_AGENT_PREFIX = 'FeatherTree/';

/**
 * 窓口に注入する実物（Electron に触るもの）を組み立てる。
 *
 * ロジックは `features/` にあり、そちらは Electron なしでテストできる。
 * ここは「どのダイアログを出すか」「どのプロセスを起こすか」だけを持つ。
 */
export function electronDeps(ctx: AppContext, getWindow: () => BrowserWindow | null): HostDeps {
  const send = createWindowSender(getWindow);
  const emit: Emit = (name, payload) => send(eventChannelOf(name), payload);

  const showOpenDialog = (options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> => {
    const window = getWindow();
    return window === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(window, options);
  };
  const firstPicked = (result: Electron.OpenDialogReturnValue): string | null => {
    const picked = result.filePaths[0];
    return result.canceled || picked === undefined ? null : picked;
  };

  return {
    appInfo: () => ({
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      userDataDir: ctx.userDataDir,
      isPackaged: app.isPackaged,
    }),
    git: () => ctx.git,
    gitVersion: () => ctx.gitVersion,
    sshPath: () => ctx.sshPath,
    settings: ctx.settings,
    /*
     * キャプション領域（OS が描く ─ □ ×）は CSS の外にあるので、テーマを変えても勝手には
     * 追従しない。好みの更新の後に塗り直す。
     * 機能のハンドラ側ではなくここに置くのは、あちらを Electron 非依存に保つため。
     */
    afterPreferencesChange: (before, after) => {
      if (before.theme !== after.theme) applyTitleBarOverlay(getWindow(), chromeFor(after.theme));
    },
    reloadGit: () => ctx.reloadGit(),
    sessions: () => ctx.sessions(),
    commandLog: () => ctx.commandLog,
    emit,

    pickDirectory: async () => firstPicked(await showOpenDialog({ properties: ['openDirectory'] })),

    /*
     * 設定画面のファイル選択（決定 7 の git.exe 指定、決定 13 追記の SSH 鍵指定）。
     *
     * renderer からはフィルタも初期フォルダも受け取らず、用途だけで main が決める
     * （pickDirectory が openDirectory を固定しているのと同じ思想）。
     * 秘密鍵は拡張子を持たない（id_ed25519）のでフィルタを掛けず、代わりに
     * 隠しファイルを見せる——macOS / Linux の ~/.ssh は showHiddenFiles が無いと辿れない。
     */
    pickFile: async (kind) => {
      const options: Electron.OpenDialogOptions =
        kind === 'git-executable'
          ? process.platform === 'win32'
            ? { title: 'git.exe を選択', properties: ['openFile'], filters: [{ name: 'git', extensions: ['exe'] }] }
            : // Windows 以外の git は拡張子を持たないのでフィルタを掛けない。
              // /usr や /opt は隠しフォルダ扱いなので、見せないと辿れない。
              { title: 'git を選択', properties: ['openFile', 'showHiddenFiles'] }
          : {
              title: 'SSH 秘密鍵を選択',
              defaultPath: join(app.getPath('home'), '.ssh'),
              properties: ['openFile', 'showHiddenFiles'],
            };
      return firstPicked(await showOpenDialog(options));
    },

    openPath: (absolutePath) => shell.openPath(absolutePath),
    showItemInFolder: (absolutePath) => {
      shell.showItemInFolder(absolutePath);
    },
    resolveTerminal: (cwd) => locateTerminal({ env: process.env, cwd, gitPath: ctx.git?.gitPath ?? null }),

    /*
     * ターミナルの起動（決定 26）。
     *
     * shell: false + 引数配列。コマンド文字列は組み立てない（決定 6 と同じ理由で、
     * 引用符とスペースの事故を根本から避ける）。
     * detached + unref でアプリから切り離す。付けないとアプリ終了時に道連れになり、
     * windowsHide も false でなければコンソールの窓が出ない。
     * stdio を捨てるのは、相手の出力を読む気が無いため（読まないパイプは詰まる）。
     */
    launchTerminal: (launch, cwd) => {
      // locateTerminal は必ず絶対パスを返す契約（1-A）。相対パス・bare 名で spawn すると
      // Windows の libuv が cwd（リポジトリルート）を PATH より先に検索してしまうため、
      // 契約違反を検知したらここで落とす（起動しない）。実装ミスの検出を兼ねた防御的二重チェック。
      if (!isAbsolute(launch.exe)) {
        throw new Error('ターミナルの起動先が絶対パスではありません: ' + launch.exe);
      }
      const child = spawn(launch.exe, [...launch.args], {
        cwd,
        shell: false,
        detached: true,
        windowsHide: false,
        stdio: 'ignore',
      });
      // 起動に失敗しても本体は動き続ける。握り潰さないと unhandled になる。
      child.on('error', () => undefined);
      child.unref();
    },

    update: {
      fetchRelease: () => fetchLatestReleaseJson(net.fetch, USER_AGENT_PREFIX + app.getVersion()),
      currentVersion: () => app.getVersion(),
      now: () => Date.now(),
      getSettings: () => updateCheckSettingsOf(ctx.currentSettings()),
      setLastCheckedAt: async (at) => {
        await ctx.settings.updateInternal({ lastUpdateCheckAt: at });
      },
      openExternal: (url) => shell.openExternal(url),
    },
  };
}

/** 窓口を組み立てて ipcMain に登録する。 */
export function registerHost(ctx: AppContext, getWindow: () => BrowserWindow | null): AppHost & { readonly emit: Emit } {
  const deps = electronDeps(ctx, getWindow);
  const host = createHost(deps);
  registerDispatcher(host.dispatcher);
  return { ...host, emit: deps.emit };
}
