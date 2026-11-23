/**
 * 契約の呼び出しを受ける窓口（docs/08-refactor-plan.md 4.3）。
 *
 * どの呼び出しにも**同じ順で同じことをする**:
 *   形の検査 → 文脈の用意（中断の口）→ ハンドラ → 結果を Result に包む
 * 確認つきで断られた呼び出しには 1 回限りのトークンを添え、`confirm(token)` で続きを実行する。
 *
 * 以前はこれらをハンドラごとに手で書いていたので、検査の厚さも中断の配線も呼び出しごとに違っていた。
 *
 * 依存ゼロ。Electron を知らないので、テストは窓口を直接呼べる（下回りへの登録は base-electron）。
 */

import {
  CONFIRM_CHANNEL,
  listEndpoints,
  type ContractDef,
  type Endpoint,
  type FeatureContract,
  type InputOf,
  type OutputOf,
} from './contract.js';
import { fail, ok, type BaseErrorDto, type Result } from './result.js';
import { describeFailure } from './schema.js';

/** ハンドラに渡る、窓口が用意する分の文脈。アプリの文脈はこれを広げる。 */
export interface CallInfo {
  readonly feature: string;
  readonly name: string;
  /** 確認を経た呼び出しか（`confirm(token)` から来たときだけ true）。 */
  readonly confirmed: boolean;
}

export type HandlersOf<F extends FeatureContract, Ctx> = {
  readonly [N in keyof F]: (input: InputOf<F[N]>, ctx: Ctx) => OutputOf<F[N]> | Promise<OutputOf<F[N]>>;
};

export interface DispatcherOptions<Err extends BaseErrorDto<string>, Ctx> {
  /**
   * 呼び出し 1 回ぶんの文脈を作る。`end` は成功でも失敗でも必ず呼ばれる
   * （中断の口の登録と片付けを、ここで対にする）。
   */
  begin(info: CallInfo, input: unknown): { readonly ctx: Ctx; end(): void };
  /** ハンドラが投げたものを、呼ぶ側へ返すエラーに写す。 */
  mapError(err: unknown): Err;
  /** 形の検査に落ちたときのエラーを作る。 */
  invalidInput(detail: string): Err;
  /** 推測できない文字列を作る（Node なら crypto.randomUUID）。 */
  newToken(): string;
  /** 今の時刻（ms）。テストで差し替える。 */
  now?(): number;
  /** トークンの有効期間（ms）。既定は 5 分。 */
  tokenTtlMs?: number;
}

interface Registered<Ctx> {
  readonly endpoint: Endpoint<unknown, unknown>;
  readonly handler: (input: unknown, ctx: Ctx) => unknown;
}

interface Pending {
  readonly channel: string;
  readonly input: unknown;
  readonly expiresAt: number;
}

/** 同時に待たせておく確認の数。超えたら古いものから捨てる（画面に出る確認は 1 つずつ）。 */
const MAX_PENDING = 16;
const DEFAULT_TOKEN_TTL_MS = 5 * 60_000;

export interface Dispatcher<C extends ContractDef, Err, Ctx> {
  /** 機能 1 つぶんのハンドラを登録する。契約に載っている呼び出しすべてが要る（型で強制される）。 */
  register<F extends keyof C['features'] & string>(feature: F, handlers: HandlersOf<C['features'][F], Ctx>): void;
  /** 契約に載っているのにハンドラが無い呼び出し。起動時に空であることを確かめる。 */
  missing(): string[];
  /** チャネル名と生の入力で呼ぶ（下回りから来た呼び出し）。 */
  dispatch(channel: string, rawInput: unknown): Promise<Result<unknown, Err>>;
  /** 登録済みのチャネル名（確認の続きのチャネルを含む）。 */
  channels(): string[];
}

export function createDispatcher<C extends ContractDef, Err extends BaseErrorDto<string>, Ctx>(
  contract: C,
  options: DispatcherOptions<Err, Ctx>,
): Dispatcher<C, Err, Ctx> {
  const endpoints = listEndpoints(contract);
  const byChannel = new Map<string, { feature: string; name: string; endpoint: Endpoint<unknown, unknown> }>();
  for (const e of endpoints) byChannel.set(e.channel, e);

  const handlers = new Map<string, Registered<Ctx>>();
  const pending = new Map<string, Pending>();
  const now = options.now ?? (() => Date.now());
  const ttl = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;

  const remember = (channel: string, input: unknown): string => {
    const token = options.newToken();
    pending.set(token, { channel, input, expiresAt: now() + ttl });
    // 古いものから捨てる（Map は挿入順）
    while (pending.size > MAX_PENDING) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }
    return token;
  };

  const run = async (
    channel: string,
    input: unknown,
    confirmed: boolean,
  ): Promise<Result<unknown, Err>> => {
    const found = byChannel.get(channel);
    const registered = handlers.get(channel);
    if (found === undefined || registered === undefined) {
      return fail(options.invalidInput('知らない呼び出しです'));
    }

    const info: CallInfo = { feature: found.feature, name: found.name, confirmed };
    let scope: { readonly ctx: Ctx; end(): void };
    try {
      scope = options.begin(info, input);
    } catch (err) {
      return fail(options.mapError(err));
    }
    try {
      return ok(await registered.handler(input, scope.ctx));
    } catch (err) {
      const error = options.mapError(err);
      const confirmation = error.confirmation;
      // 確認つきで断られた。続きを実行できるよう、検査済みの入力を覚えてトークンを添える
      if (error.kind === 'needs-confirmation' && confirmation !== undefined && found.endpoint.confirmable && !confirmed) {
        const token = remember(channel, input);
        return fail({ ...error, confirmation: { ...confirmation, token } });
      }
      return fail(error);
    } finally {
      scope.end();
    }
  };

  return {
    register(feature, featureHandlers) {
      const map = featureHandlers as Readonly<Record<string, (input: unknown, ctx: Ctx) => unknown>>;
      for (const e of endpoints) {
        if (e.feature !== feature) continue;
        const handler = map[e.name];
        if (handler === undefined) continue;
        handlers.set(e.channel, { endpoint: e.endpoint, handler });
      }
    },

    missing() {
      return endpoints.filter((e) => !handlers.has(e.channel)).map((e) => `${e.feature}.${e.name}`);
    },

    channels() {
      return [...endpoints.map((e) => e.channel), CONFIRM_CHANNEL];
    },

    async dispatch(channel, rawInput) {
      if (channel === CONFIRM_CHANNEL) {
        if (typeof rawInput !== 'string') return fail(options.invalidInput('確認の合言葉が文字列ではありません'));
        const waiting = pending.get(rawInput);
        // 1 回限り。見つかっても見つからなくても、同じ合言葉は二度と使えない
        pending.delete(rawInput);
        if (waiting === undefined || waiting.expiresAt < now()) {
          return fail(options.invalidInput('確認の有効期限が切れました。もう一度操作してください'));
        }
        return run(waiting.channel, waiting.input, true);
      }

      const found = byChannel.get(channel);
      if (found === undefined) return fail(options.invalidInput('知らない呼び出しです'));
      const parsed = found.endpoint.input.parse(rawInput, '');
      if (!parsed.ok) return fail(options.invalidInput(describeFailure(parsed)));
      return run(channel, parsed.value, false);
    },
  };
}
