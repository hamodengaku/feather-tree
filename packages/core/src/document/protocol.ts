/*
 * main と作業スレッドのやり取りの形（決定 36）。**型だけ。**
 *
 * 載せてよいのは構造化複製できる値だけ（関数・クラスの実体は渡らない）。
 */

import type { DocumentMethods } from './methods.js';

export type MethodName = keyof DocumentMethods;
export type InputOf<M extends MethodName> = DocumentMethods[M]['input'];
export type OutputOf<M extends MethodName> = DocumentMethods[M]['output'];

/** main → 作業スレッド。 */
export type ToDocument =
  | { readonly type: 'call'; readonly id: number; readonly method: MethodName; readonly input: unknown }
  /** 流し込み（git の出力）の 1 塊。受け取ったら `ack` を返す。 */
  | { readonly type: 'data'; readonly stream: number; readonly bytes: Uint8Array }
  /** 流し込みの終わり。`found` が偽なら「その版にそのファイルが無い」（空のファイルとは区別する）。 */
  | { readonly type: 'end'; readonly stream: number; readonly found: boolean };

/** 作業スレッド → main。 */
export type FromDocument =
  | { readonly type: 'result'; readonly id: number; readonly value: unknown }
  | { readonly type: 'failure'; readonly id: number; readonly message: string }
  | { readonly type: 'ack'; readonly stream: number };

/** 作業スレッドの中から見た、main との接続。 */
export interface ServerPort {
  /** `transfer` に載せたものは複製せずに渡す（渡した側では使えなくなる）。 */
  post(message: FromDocument, transfer?: readonly ArrayBuffer[]): void;
  onMessage(listener: (message: ToDocument) => void): void;
}

/** main から見た、作業スレッドとの接続。 */
export interface DocumentPort {
  post(message: ToDocument): void;
  onMessage(listener: (message: FromDocument) => void): void;
  /** 相手が居なくなった（落ちた・止めた）。`error` は落ちたときの理由。 */
  onExit(listener: (error: Error | null) => void): void;
  /** 強制終了する。**解析の途中でも止まる。** */
  terminate(): Promise<void>;
}

/** 作業スレッドを 1 つ立てる口。実物は workerPort.ts、入口のファイルの場所は main が知っている。 */
export type OpenDocumentPort = () => DocumentPort;
