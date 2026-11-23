import { ipcMain, type BrowserWindow } from 'electron';

/**
 * 契約の窓口（base-contract の dispatcher）を、Electron の IPC へつなぐ。
 *
 * 土台としての約束: **チャネルの登録を 1 本ずつ手で書かない。** 窓口が知っているチャネルを回して
 * 登録するので、呼び出しを足しても、ここと preload は触らなくてよい。
 */

/** ここで使う分だけの窓口の形（base-contract の Dispatcher が満たす）。 */
export interface DispatcherLike {
  channels(): string[];
  dispatch(channel: string, input: unknown): Promise<unknown>;
}

/** 窓口の全チャネルを ipcMain に登録する。戻り値を呼ぶと登録を外す（テスト・再登録用）。 */
export function registerDispatcher(dispatcher: DispatcherLike): () => void {
  const channels = dispatcher.channels();
  for (const channel of channels) {
    // 送信元のフレームは見ない（外部への遷移とウィンドウの生成は hardenWindow が全面的に塞いでいる）
    ipcMain.handle(channel, (_event, input: unknown) => dispatcher.dispatch(channel, input));
  }
  return () => {
    for (const channel of channels) ipcMain.removeHandler(channel);
  };
}

/**
 * ウィンドウへ通知を送る口を作る。ウィンドウが無い・破棄済みなら黙って捨てる
 * （起動の途中や終了の途中に来た通知で落ちない）。
 */
export function createWindowSender(
  getWindow: () => BrowserWindow | null,
): (channel: string, payload: unknown) => void {
  return (channel, payload) => {
    const window = getWindow();
    if (window === null || window.isDestroyed()) return;
    window.webContents.send(channel, payload);
  };
}
