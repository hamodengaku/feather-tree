/**
 * 境界。ロジックを書かない。
 *
 * チャネル名を renderer に露出させず、契約（`@feathertree/ipc` の `contract`）に載っている呼び出しと
 * 通知だけを公開する。橋は契約から組むので、呼び出しを足してもここは変わらない
 * （docs/08-refactor-plan.md 4.3）。
 *
 * sandbox: true で動くため、ここで使えるのは electron の contextBridge / ipcRenderer だけ
 * （docs/01-architecture.md 2 章）。契約の定義は依存ゼロの純粋なコードなので、バンドルに含めてよい。
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { createBridge } from '@feathertree/ipc';

const bridge = createBridge({
  invoke: (channel, input) => ipcRenderer.invoke(channel, input),
  subscribe: (channel, listener) => {
    const handler = (_event: IpcRendererEvent, payload: unknown): void => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
});

contextBridge.exposeInMainWorld('ft', bridge);
