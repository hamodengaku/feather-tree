import { join } from 'node:path';
import { app, BrowserWindow, Menu, protocol } from 'electron';
import { augmentPathForMac, killAllGitProcesses, runningGitCount } from '@feathertree/core';
import { hardenWindow, titleBarOverlayOptions, writeStartupMetrics } from '@feathertree/base-electron';
import { AppContext } from './appContext.js';
import { toCommandLogEntryDto } from './features/commandLogDto.js';
import { registerHost } from './host/electron.js';
import { MEDIA_SCHEME, mediaResponse } from './media/mediaResponse.js';
import { sessionChangeNotifier } from './host/notifications.js';
import { STARTUP_UPDATE_CHECK_DELAY_MS } from './updateCheck.js';
import { WINDOW_BACKGROUND, chromeFor } from './windowChrome.js';
import {
  HandoverLatch,
  type HandoverTrigger,
  SPLASH_SAFETY_MS,
  createSplashWindow,
  delay,
  fadeOutAndClose,
  remainingHoldMs,
} from './splashWindow.js';

const processStart = Date.now();

// macOS を Finder / Dock から起動すると PATH に Homebrew 等が入らない。git の探索
// （AppContext.initialize）と git の子プロセスの両方に効かせるため、最初に 1 回だけ補う。
const augmentedPath = augmentPathForMac(process.env['PATH']);
if (augmentedPath !== undefined) process.env['PATH'] = augmentedPath;

// app.whenReady() より前に呼ぶ必要がある（Chromium のキャッシュ位置もこれに従う）。
// 既定の %APPDATA% は使わない（docs/01-architecture.md 10 章）。
const context = new AppContext();
app.setPath('userData', context.userDataDir);

// 画像・音声の中身を渡す URL（決定 37）。これも app.whenReady() より前に呼ぶ必要がある。
// stream が無いと、音声の再生位置を動かせない
protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true } }]);

/**
 * 開発モードのウィンドウアイコン。
 *
 * パッケージ済みの exe / .app にはアイコンが埋め込まれているので指定不要。
 * 開発時は指定しないと Electron の既定アイコンが出るので、build/ から読む
 * （build/ は files に含めていないため、パッケージ後は存在しない）。
 *
 * 配布物と同じ絵を見るため、マスター（icon-app.png）ではなく
 * 実際に .ico へ入る素材（build/icon/256.png）を読む。
 */
function resolveWindowIcon(): string | undefined {
  if (app.isPackaged) return undefined;
  return join(app.getAppPath(), 'build', 'icon', '256.png');
}

let mainWindow: BrowserWindow | null = null;
let appReadyMs = 0;

/**
 * main の窓口（契約の呼び出しを受ける側。docs/08-refactor-plan.md 4.3）。null なら未登録
 * （起動処理が途中で失敗した場合等）。登録は app.whenReady 内の try ブロックで行う。
 *
 * renderer への通知（`emit`）、終了時の中止（`abortAll`）、更新通知（決定 29）の起動時チェックを
 * ここから呼ぶ。
 */
let host: ReturnType<typeof registerHost> | null = null;

/**
 * スプラッシュ（決定 28）。起動中だけ存在する。
 *
 * 閉じる経路が 3 つある（正常終了・起動処理の失敗・保険タイマー）ので、
 * 二重に閉じないよう handOverToMainWindow() の 1 箇所に集約する。
 */
let splashWindow: BrowserWindow | null = null;
let splashShownAt = 0;
let splashShownMs: number | undefined;
let splashSafetyTimer: NodeJS.Timeout | null = null;

/**
 * 引き渡しのラッチ（splashWindow.ts）。
 *
 * **1 つの boolean にしてはいけない。** 「引き渡し済み」でまとめると、保険タイマーが
 * 先に鳴ってスプラッシュだけを閉じた後、遅れて来た ready-to-show が即 return し、
 * show: false のまま見えないウィンドウを抱えたプロセスが常駐する（2026-09-19 実測）。
 */
const handover = new HandoverLatch();

/**
 * 起動処理が走っている間は true。
 *
 * 本体ウィンドウが生まれる前にスプラッシュが閉じると window-all-closed が走るため、
 * この間だけ app.quit() を抑える。抑えないと**起動が遅い環境で無言で終了する**。
 */
let startupInProgress = true;

/**
 * スプラッシュから本体へ渡す。
 *
 * **順番が重要**: 本体を show() してからスプラッシュを閉じる。
 * 逆にすると、本体が無い瞬間に `window-all-closed` が走ってアプリが終了する
 * （docs/01-architecture.md 11 章）。
 */
async function handOverToMainWindow(trigger: HandoverTrigger): Promise<void> {
  const window = mainWindow;
  const hasMain = window !== null && !window.isDestroyed();
  const { showMain, closeSplash } = handover.decide(trigger, hasMain);
  if (!showMain && !closeSplash) return;

  // 保険タイマーは「起動が固まったまま板が残る」ための網なので、用が済んだら必ず止める
  if (trigger !== "safety-timer" && splashSafetyTimer !== null) {
    clearTimeout(splashSafetyTimer);
    splashSafetyTimer = null;
  }

  const splash = closeSplash ? splashWindow : null;
  if (closeSplash) splashWindow = null;

  // スプラッシュを出していた時間が最低表示時間に届いていなければ、その分だけ待つ
  if (splash !== null && !splash.isDestroyed()) {
    await delay(remainingHoldMs(splashShownAt, Date.now()));
  }

  if (showMain && window !== null) {
    window.show();
    const windowShownMs = Date.now() - processStart;
    writeStartupMetrics(context.userDataDir, {
      appReadyMs,
      readyToShowMs,
      ...(splashShownMs === undefined ? {} : { splashShownMs }),
      windowShownMs,
    });

    /*
     * 更新通知（決定 29）: 本体ウィンドウ表示後に、数秒待ってから 1 回だけ確認する。
     * setTimeout にしてあるのは、show() 直後の重い時間帯とネットワーク処理を重ねないため
     * （決定 28 の起動を 1ms も遅らせない、という制約はここまでで満たしている）。
     */
    const registered = host;
    if (registered !== null) {
      setTimeout(() => void registered.runStartupUpdateCheck(), STARTUP_UPDATE_CHECK_DELAY_MS);
    }
  }

  if (splash !== null) await fadeOutAndClose(splash);
}

let readyToShowMs = 0;

function createWindow(): BrowserWindow {
  const { theme } = context.currentSettings().preferences;
  const icon = resolveWindowIcon();

  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: WINDOW_BACKGROUND[theme],
    title: 'FeatherTree',
    /*
     * 決定 24: OS のタイトル行を消し、その高さを renderer のタブ段が受け取る。
     * 'hidden' は枠の描画だけを消す指定で、frame: false とは違いリサイズ枠・Snap Layouts・
     * ダブルクリック最大化は OS 側に残る。最小化 / 最大化 / 閉じるも OS が右上へ描き続けるため、
     * ウィンドウ操作用の IPC を持たなくて済む。色はテーマ切替時に host/electron.ts（設定の更新の口）が塗り直す。
     */
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlayOptions(chromeFor(theme)),
    ...(icon === undefined ? {} : { icon }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged,
      spellcheck: false,
      backgroundThrottling: true,
    },
  });

  hardenWindow(window);

  /*
   * show() はここでは呼ばない（決定 28）。
   * スプラッシュの最低表示時間を待ってから出すので、引き渡しに任せる。
   * readyToShowMs は「表示できるようになった時刻」として、実際に見えた時刻とは別に記録する。
   */
  window.once('ready-to-show', () => {
    readyToShowMs = Date.now() - processStart;
    void handOverToMainWindow('main-ready');
  });

  /**
   * 決定 14: 自動更新はウィンドウ復帰時と手動のみ。
   * ポーリングもファイル監視もしない。ここが唯一の自動的な入口。
   *
   * refocusUpdateMode で分岐する: 'auto' は従来通り無条件で更新、'none' は何もしない
   * （手動更新ボタンのみ）、'modal' は自動更新せず renderer に確認を委ねる
   * （renderer が「更新する」を選んだときだけ既存の手動更新経路 sessionRefresh を呼ぶ）。
   * いずれもウィンドウフォーカスが唯一の入口であることは変わらず、ポーリングは増えない。
   */
  window.on('focus', () => {
    const sessions = context.sessions();
    const activeId = sessions?.activeId;
    if (sessions === null || activeId === null || activeId === undefined) return;

    const mode = context.currentSettings().preferences.refocusUpdateMode;
    if (mode === 'none') return;
    if (mode === 'modal') {
      host?.emit('focusRefreshPrompt', { sessionId: activeId });
      return;
    }
    // 断面の世代が進んだことは、セッションの通知（onSessionChange → `sessionChanged`）が伝える。
    // renderer は世代を見て、いま見せているものだけを読み直す
    void sessions.requestStatusRefresh(activeId).catch(() => undefined);
  });

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl !== undefined) void window.loadURL(devUrl);
  else void window.loadFile(join(__dirname, '../renderer/index.html'));

  return window;
}

/**
 * 走行中の git を孫プロセスごと落とす（docs/01-architecture.md 11 章 2026-09-19 追加分）。
 *
 * これをせずに終了すると、クローン中の git clone が孤児として走り続け、
 * **クローン先フォルダが「使用中」でエクスプローラから削除できなくなる。**
 * child_process は detached: false だが、Windows では親の終了で子は落ちない。
 *
 * 順番: 先に AbortController を立てて git 層に「やめろ」と伝え、
 * それでも残っているものを taskkill /T /F で刈る。
 */
let shuttingDown = false;

async function stopRunningGit(): Promise<void> {
  host?.abortAll();
  await context.releaseDocuments();
  if (runningGitCount() === 0) return;
  await killAllGitProcesses();
}

app.on('before-quit', (event) => {
  // 再入で無限ループしない。2 回目はそのまま終わらせる
  if (shuttingDown) return;
  shuttingDown = true;
  // git が走っていなくても、プレビューの一時ファイルを消すまで待つ（決定 37）
  event.preventDefault();
  void stopRunningGit().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  /*
   * **起動中は終了しない。** 本体ウィンドウが生まれる前にスプラッシュが閉じると
   * ここへ来てしまい、起動が遅い環境でアプリが無言で消える（2026-09-19 実測）。
   * 起動処理が終われば本体があるので、この抑制は自然に外れる。
   */
  if (startupInProgress) return;
  app.quit();
});

void app.whenReady().then(async () => {
  appReadyMs = Date.now() - processStart;
  // macOS はウィンドウにアイコンを持たない（BrowserWindow の icon は無視される）。
  // 開発時に Dock が Electron の既定アイコンになるので、同じ素材を Dock へ直接渡す。
  const devIcon = resolveWindowIcon();
  if (devIcon !== undefined) app.dock?.setIcon(devIcon);
  // Electron 既定のメニュー（File / Edit / View / Window）は git クライアントには不要。
  // 縦の表示領域を無駄にするので出さない。
  //
  // macOS だけは最小のメニューを置く。メニューバーはウィンドウの外なので領域を食わず、
  // 逆に Edit メニューの role が無いと入力欄で Cmd+C / V / X / A / Z が効かなくなる
  // （macOS ではこれらのショートカットをメニュー項目が受け持つ）。Cmd+Q も同じ。
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  );

  /*
   * スプラッシュ（決定 28）を最優先で出す。
   *
   * 設定の読み込みだけ先に済ませる（JSON 1 本なので速い）。テーマに合わせた背景色で
   * 出したいので設定が要るが、この後の git 探索やタブ復元を待つ必要は無い。
   */
  await context.loadSettings();
  splashWindow = createSplashWindow(context.currentSettings().preferences.theme, app.getVersion());
  splashShownAt = Date.now();
  splashShownMs = splashShownAt - processStart;
  // 起動処理が固まっても、閉じるボタンの無い板が残り続けないようにする
  splashSafetyTimer = setTimeout(() => void handOverToMainWindow('safety-timer'), SPLASH_SAFETY_MS);

  protocol.handle(MEDIA_SCHEME, (request) => mediaResponse(request, (id) => context.findMedia(id)));

  try {
    await context.initialize();
    await context.restoreSessions();
    const registered = registerHost(context, () => mainWindow);
    host = registered;
    /*
     * git の実行開始と終了をコマンドバーへ送る（決定 26）。発火点は RepositorySession の観測の口
     * （git の spawn の 1 か所から来る）と、git ではない作業を包む RepositorySession.activity() の 2 つだけ。
     * 実行ログの追記は CommandLog.add が発火点なので、セッションの git もクローンも同じ経路で届く。
     */
    context.onCommandStart = (event) => registered.emit('commandStart', event);
    context.onCommandEnd = (opId) => registered.emit('commandEnd', { opId });
    context.commandLog.onAdd((entry) => registered.emit('commandLogged', toCommandLogEntryDto(entry)));
    /*
     * セッションの断面の世代が進んだら、renderer へ伝える（操作・更新 1 つにつき 1 回）。
     * 発火点はセッションの 1 か所なので、操作を足しても通知を書き足さない。
     * renderer への通知は、すべて窓口の `emit` を通す（名前と中身の型は契約から決まる）。
     */
    context.onSessionChange = sessionChangeNotifier(registered.emit);
    mainWindow = createWindow();
    /*
     * 'closed' では遅い（webContents が消えた後）。クローン中に × を押した場合、
     * ここで止めないと git が孤児になる。閉じるのは止めず、後始末だけ走らせる
     * （before-quit がもう一度面倒を見るので、ここで preventDefault はしない）。
     */
    mainWindow.on('close', () => {
      host?.abortAll();
    });
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  } catch (err) {
    /*
     * 起動処理が投げてもスプラッシュは必ず閉じる。
     * ここで閉じないと、枠なし・常に手前・閉じるボタン無しの板だけが残る。
     * 本体ウィンドウが無い状態で閉じるとアプリは終了するが、
     * 起動に失敗しているのだからそれが正しい振る舞い。
     */
    await handOverToMainWindow('startup-failed');
    throw err;
  } finally {
    // 成功しても失敗しても、ここから先は window-all-closed を通常どおり働かせる
    startupInProgress = false;
  }
});
