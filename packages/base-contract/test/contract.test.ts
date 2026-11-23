import { describe, expect, it } from 'vitest';
import {
  CONFIRM_CHANNEL,
  array,
  buildBridge,
  channelOf,
  command,
  createDispatcher,
  event,
  eventChannelOf,
  int,
  query,
  string,
  type BaseErrorDto,
  type BridgeOf,
  type CallInfo,
  type ConfirmationDto,
  type Result,
} from '../src/index.js';

/*
 * 契約から橋と窓口を導く仕組み（docs/08-refactor-plan.md 4.3）。
 *
 * 見るもの: 形の検査が必ず先に掛かること / 文脈の片付けが必ず走ること /
 * 確認が 1 回限りのトークンでだけ通ること / 契約に載っているのにハンドラが無いものを数えられること。
 */

interface Item {
  readonly name: string;
}

const contract = {
  features: {
    items: {
      list: query({}).returns<readonly Item[]>(),
      get: query({ index: int({ min: 0 }) }).returns<Item | null>(),
      add: command({ name: string({ min: 1, max: 10 }) }).returns<number>(),
      remove: command({ names: array(string(), { max: 3 }) }, { confirmable: true }).returns<number>(),
    },
    other: {
      ping: query({}).returns<'pong'>(),
    },
  },
  events: {
    changed: event<{ readonly count: number }>(),
  },
} as const;

type Err = BaseErrorDto<string>;

class NeedsConfirmation extends Error {
  readonly confirmation: ConfirmationDto;
  constructor(action: string) {
    super('確認が必要です');
    this.confirmation = { action, title: '消しますか', message: '消します', confirmLabel: '消す', recoverable: false };
  }
}

function setup(options: { now?: () => number } = {}) {
  let items: Item[] = [{ name: 'a' }, { name: 'b' }];
  const log: string[] = [];
  let tokenSeq = 0;

  interface Ctx {
    readonly info: CallInfo;
    requireConfirmed(action: string): void;
  }

  const dispatcher = createDispatcher<typeof contract, Err, Ctx>(contract, {
    begin(info) {
      log.push(`begin ${info.feature}.${info.name}`);
      return {
        ctx: {
          info,
          requireConfirmed(action) {
            if (!info.confirmed) throw new NeedsConfirmation(action);
          },
        },
        end: () => log.push(`end ${info.feature}.${info.name}`),
      };
    },
    mapError(err) {
      if (err instanceof NeedsConfirmation) {
        return { kind: 'needs-confirmation', message: err.message, confirmation: err.confirmation };
      }
      return { kind: 'internal', message: err instanceof Error ? err.message : '不明' };
    },
    invalidInput: (detail) => ({ kind: 'invalid-input', message: '入力の形式が不正です', detail }),
    newToken: () => `token-${String((tokenSeq += 1))}`,
    ...(options.now === undefined ? {} : { now: options.now }),
    tokenTtlMs: 1000,
  });

  dispatcher.register('items', {
    list: () => items,
    get: ({ index }) => items[index] ?? null,
    add: ({ name }) => {
      if (name === 'boom') throw new Error('壊れました');
      items = [...items, { name }];
      return items.length;
    },
    remove: ({ names }, ctx) => {
      ctx.requireConfirmed('remove-items');
      items = items.filter((i) => !names.includes(i.name));
      return items.length;
    },
  });

  return { dispatcher, log, current: () => items };
}

describe('窓口（dispatcher）', () => {
  it('形の検査に通った入力だけがハンドラへ届く', async () => {
    const { dispatcher, log, current } = setup();

    const good = await dispatcher.dispatch(channelOf('items', 'add'), { name: 'c', extra: 'ignored' });
    expect(good).toEqual({ ok: true, value: 3 });

    const bad = await dispatcher.dispatch(channelOf('items', 'add'), { name: '' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.kind).toBe('invalid-input');
      expect(bad.error.detail).toContain('name');
    }
    // 断った呼び出しは文脈すら作らない（ハンドラの前準備が走らない）
    expect(log).toEqual(['begin items.add', 'end items.add']);
    expect(current()).toHaveLength(3);
  });

  it('知らないチャネルは断る', async () => {
    const { dispatcher } = setup();
    const result = await dispatcher.dispatch('call:items.nope', {});
    expect(result.ok).toBe(false);
  });

  it('ハンドラが投げても Result で返り、文脈の片付けは必ず走る', async () => {
    const { dispatcher, log } = setup();
    const result = await dispatcher.dispatch(channelOf('items', 'add'), { name: 'boom' });
    expect(result).toEqual({ ok: false, error: { kind: 'internal', message: '壊れました' } });
    expect(log).toEqual(['begin items.add', 'end items.add']);
  });

  it('確認つきで断られたら合言葉が付き、それでだけ続きを実行できる', async () => {
    const { dispatcher, current } = setup();

    const refused = await dispatcher.dispatch(channelOf('items', 'remove'), { names: ['a'] });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.kind).toBe('needs-confirmation');
    const token = refused.error.confirmation?.token;
    expect(token).toBe('token-1');
    expect(current()).toHaveLength(2);

    const done = await dispatcher.dispatch(CONFIRM_CHANNEL, token);
    expect(done).toEqual({ ok: true, value: 1 });
    expect(current().map((i) => i.name)).toEqual(['b']);

    // 1 回限り
    const again = await dispatcher.dispatch(CONFIRM_CHANNEL, token);
    expect(again.ok).toBe(false);
  });

  it('入力に confirmed のような欄を足しても、確認は素通りしない', async () => {
    const { dispatcher, current } = setup();
    const result = await dispatcher.dispatch(channelOf('items', 'remove'), { names: ['a'], confirmed: true });
    expect(result.ok).toBe(false);
    expect(current()).toHaveLength(2);
  });

  it('合言葉は期限が切れると使えない。でたらめな合言葉も使えない', async () => {
    let clock = 0;
    const { dispatcher, current } = setup({ now: () => clock });

    const refused = await dispatcher.dispatch(channelOf('items', 'remove'), { names: ['a'] });
    const token = refused.ok ? undefined : refused.error.confirmation?.token;
    clock = 5000;
    expect((await dispatcher.dispatch(CONFIRM_CHANNEL, token)).ok).toBe(false);
    expect((await dispatcher.dispatch(CONFIRM_CHANNEL, 'guess')).ok).toBe(false);
    expect((await dispatcher.dispatch(CONFIRM_CHANNEL, { token })).ok).toBe(false);
    expect(current()).toHaveLength(2);
  });

  it('契約に載っているのにハンドラが無い呼び出しを数えられる', () => {
    const { dispatcher } = setup();
    expect(dispatcher.missing()).toEqual(['other.ping']);
    dispatcher.register('other', { ping: () => 'pong' as const });
    expect(dispatcher.missing()).toEqual([]);
  });
});

describe('橋（buildBridge）', () => {
  it('契約から関数を並べ、チャネル名は呼ぶ側に現れない', async () => {
    const { dispatcher } = setup();
    dispatcher.register('other', { ping: () => 'pong' as const });
    const listeners = new Map<string, (payload: unknown) => void>();

    const bridge: BridgeOf<typeof contract, Err> = buildBridge<typeof contract, Err>(contract, {
      invoke: (channel, input) => dispatcher.dispatch(channel, input),
      subscribe: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });

    // 入力に欄が無い呼び出しは引数を省ける
    const list: Result<readonly Item[], Err> = await bridge.items.list();
    expect(list).toEqual({ ok: true, value: [{ name: 'a' }, { name: 'b' }] });

    const got = await bridge.items.get({ index: 1 });
    expect(got).toEqual({ ok: true, value: { name: 'b' } });

    expect(await bridge.other.ping()).toEqual({ ok: true, value: 'pong' });

    // 確認つきの呼び出し → 合言葉で続き
    const refused = await bridge.items.remove({ names: ['a'] });
    const token = refused.ok ? '' : (refused.error.confirmation?.token ?? '');
    expect(await bridge.confirm(token)).toEqual({ ok: true, value: 1 });

    // 通知
    const seen: number[] = [];
    const stop = bridge.on.changed((payload) => seen.push(payload.count));
    listeners.get(eventChannelOf('changed'))?.({ count: 3 });
    stop();
    expect(seen).toEqual([3]);
    expect(listeners.size).toBe(0);
  });

  it('橋の予約語と衝突する機能の名前は組めない', () => {
    const bad = { features: { on: {} }, events: {} } as const;
    expect(() => buildBridge(bad, { invoke: () => Promise.resolve(null), subscribe: () => () => undefined })).toThrow();
  });
});
