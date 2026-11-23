/**
 * プロセス間の契約の定義（docs/08-refactor-plan.md 4.3）。
 *
 * **1 本の呼び出しを 1 か所に書く。** 入力の形（実行時に検査する）と出力の型を並べて宣言し、
 * 呼ぶ側の橋（`buildBridge`）と受ける側の窓口（dispatcher.ts）の両方をここから導く。
 * 呼び出しを足すたびに、契約・橋・登録・型の写しを手で揃える必要が無くなる。
 *
 * 依存ゼロ。Node も electron も DOM も使わない。
 */

import type { Result } from './result.js';
import { object, type ObjectOf, type Schema, type Shape } from './schema.js';

/** `query` は状態を変えない読み取り、`command` は状態を変えうる操作。 */
export type EndpointKind = 'query' | 'command';

export interface Endpoint<I, O> {
  readonly kind: EndpointKind;
  readonly input: Schema<I>;
  /**
   * 確認を求めうる呼び出しか。受ける側が `needs-confirmation` で断ったとき、
   * 窓口が 1 回限りのトークンを添える（`confirm(token)` で続きを実行できる）。
   */
  readonly confirmable: boolean;
  /** 出力の型を運ぶためだけの欄。実行時には存在しない。 */
  readonly __output?: O;
}

interface EndpointBuilder<I> {
  /** 出力の型を決める（実行時の検査はしない。出すのは信頼できる側）。 */
  returns<O>(): Endpoint<I, O>;
}

function builder<S extends Shape>(kind: EndpointKind, input: S, confirmable: boolean): EndpointBuilder<ObjectOf<S>> {
  const schema = object(input);
  return { returns: () => ({ kind, input: schema, confirmable }) };
}

/** 状態を変えない読み取り。 */
export function query<S extends Shape>(input: S): EndpointBuilder<ObjectOf<S>> {
  return builder('query', input, false);
}

export interface CommandOptions {
  /** 受ける側が確認を求めることがある（不可逆な操作など）。既定は false。 */
  readonly confirmable?: boolean;
}

/** 状態を変えうる操作。 */
export function command<S extends Shape>(input: S, options: CommandOptions = {}): EndpointBuilder<ObjectOf<S>> {
  return builder('command', input, options.confirmable === true);
}

/** 受ける側から呼ぶ側への通知。 */
export interface EventDef<P> {
  /** 中身の型を運ぶためだけの欄。実行時には存在しない。 */
  readonly __payload?: P;
}

export function event<P>(): EventDef<P> {
  return {};
}

/* eslint-disable @typescript-eslint/no-explicit-any -- 契約の入れ物は、個々の入出力の型を問わない */
export type FeatureContract = Readonly<Record<string, Endpoint<any, any>>>;

export interface ContractDef {
  readonly features: Readonly<Record<string, FeatureContract>>;
  readonly events: Readonly<Record<string, EventDef<any>>>;
}

export type InputOf<E> = E extends Endpoint<infer I, any> ? I : never;
export type OutputOf<E> = E extends Endpoint<any, infer O> ? O : never;
export type PayloadOf<E> = E extends EventDef<infer P> ? P : never;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** 入力に欄が 1 つも無い呼び出しは、引数を省ける。 */
type Caller<I, O, Err> = Record<string, never> extends I
  ? (input?: I) => Promise<Result<O, Err>>
  : (input: I) => Promise<Result<O, Err>>;

/** 呼ぶ側から見た橋の形。契約から決まる。 */
export type BridgeOf<C extends ContractDef, Err> = {
  readonly [F in keyof C['features']]: {
    readonly [N in keyof C['features'][F]]: Caller<
      InputOf<C['features'][F][N]>,
      OutputOf<C['features'][F][N]>,
      Err
    >;
  };
} & {
  /** 通知の購読。戻り値を呼ぶと購読をやめる。 */
  readonly on: {
    readonly [K in keyof C['events']]: (listener: (payload: PayloadOf<C['events'][K]>) => void) => () => void;
  };
  /**
   * 確認つきで断られた呼び出しの続きを実行する。
   * 結果の型は、断られた元の呼び出しと同じ（型の上では呼ぶ側が知っている）。
   */
  confirm(token: string): Promise<Result<unknown, Err>>;
};

/** 橋の予約語。機能の名前に使えない。 */
const RESERVED_FEATURES: ReadonlySet<string> = new Set(['on', 'confirm']);

/** 呼び出しのチャネル名。橋と窓口の両方がここから作るので、食い違わない。 */
export function channelOf(feature: string, name: string): string {
  return `call:${feature}.${name}`;
}

/** 通知のチャネル名。 */
export function eventChannelOf(name: string): string {
  return `event:${name}`;
}

/** 確認の続きを実行するチャネル名。 */
export const CONFIRM_CHANNEL = 'call:@confirm';

/** 契約が橋として組める形か確かめる（名前の衝突）。組めなければ投げる。 */
export function assertContract(contract: ContractDef): void {
  for (const feature of Object.keys(contract.features)) {
    if (RESERVED_FEATURES.has(feature)) {
      throw new Error(`機能の名前「${feature}」は橋の予約語と衝突します`);
    }
  }
}

/** 呼ぶ側が持つ、下回りの口。Electron なら ipcRenderer の invoke / on。 */
export interface BridgeTransport {
  invoke(channel: string, input: unknown): Promise<unknown>;
  subscribe(channel: string, listener: (payload: unknown) => void): () => void;
}

/**
 * 契約から、呼ぶ側の橋を組む。
 *
 * 機能と呼び出しの名前を回して関数を並べるだけで、チャネル名は呼ぶ側のコードに現れない。
 * 入力の検査は受ける側が行う（呼ぶ側は信頼できない側なので、ここで検査しても守りにならない）。
 */
export function buildBridge<C extends ContractDef, Err>(contract: C, transport: BridgeTransport): BridgeOf<C, Err> {
  assertContract(contract);
  const bridge: Record<string, unknown> = {};

  for (const feature of Object.keys(contract.features)) {
    const endpoints = contract.features[feature] ?? {};
    const calls: Record<string, unknown> = {};
    for (const name of Object.keys(endpoints)) {
      const channel = channelOf(feature, name);
      calls[name] = (input?: unknown) => transport.invoke(channel, input ?? {});
    }
    bridge[feature] = calls;
  }

  const on: Record<string, unknown> = {};
  for (const name of Object.keys(contract.events)) {
    const channel = eventChannelOf(name);
    on[name] = (listener: (payload: unknown) => void) => transport.subscribe(channel, listener);
  }
  bridge['on'] = on;
  bridge['confirm'] = (token: string) => transport.invoke(CONFIRM_CHANNEL, token);

  return bridge as BridgeOf<C, Err>;
}

/** 契約に載っている呼び出しを、機能と名前の組で並べる（登録や網羅の検査に使う）。 */
export function listEndpoints(
  contract: ContractDef,
): { readonly feature: string; readonly name: string; readonly channel: string; readonly endpoint: Endpoint<unknown, unknown> }[] {
  const out: { feature: string; name: string; channel: string; endpoint: Endpoint<unknown, unknown> }[] = [];
  for (const feature of Object.keys(contract.features)) {
    const endpoints = contract.features[feature] ?? {};
    for (const name of Object.keys(endpoints)) {
      const endpoint = endpoints[name];
      if (endpoint !== undefined) out.push({ feature, name, channel: channelOf(feature, name), endpoint });
    }
  }
  return out;
}
