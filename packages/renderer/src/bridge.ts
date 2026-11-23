import { createBridgeProxy } from '@feathertree/base-ui';
import type { Bridge } from '@feathertree/ipc';

declare global {
  interface Window {
    readonly ft: Bridge;
  }
}

/**
 * preload が公開した橋。renderer から外界への唯一の出口。契約（`@feathertree/ipc` の `contract`）から
 * 組まれていて、呼び出しは `api.<機能>.<名前>({ ... })` の形になる。
 *
 * 遅延解決なので読み込み時点では window を参照しない
 * （状態の層に偽の橋を注入してテストできる）。
 */
export const api: Bridge = createBridgeProxy<Bridge>('ft');
