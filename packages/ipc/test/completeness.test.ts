import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONFIRM_CHANNEL,
  assertContract,
  channelOf,
  eventChannelOf,
  listEndpoints,
  type Schema,
} from '@feathertree/base-contract';
import { contract, createBridge } from '../src/index.js';

const root = resolve(import.meta.dirname, '../../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/*
 * 契約の単一定義（src/features/index.ts）の検証（docs/08-refactor-plan.md 4.3）。
 *
 * 以前は、main の登録・preload の公開・型定義が 3 か所に手で書かれていて、片方だけ足して忘れる事故を
 * ソースの文字列の突き合わせで検出していた。いまは橋も窓口も契約から導くので、取りこぼしは構造上起きない。
 * ここでは、契約そのものが橋として組める形であることと、境界のファイルが契約を迂回していないことを確かめる。
 * 「契約に載っている呼び出しのすべてにハンドラがある」は、型（`HandlersOf`）と main の起動時の検査が見る
 * （packages/main/test/host.test.ts）。
 */
describe('契約の単一定義', () => {
  const endpoints = listEndpoints(contract);

  it('橋として組める（機能の名前が予約語と衝突しない）', () => {
    expect(() => assertContract(contract)).not.toThrow();
  });

  it('呼び出しが 60 本以上ある（取り違えの検出の前提）', () => {
    expect(endpoints.length).toBeGreaterThanOrEqual(60);
  });

  it('チャネル名が重複しない（呼び出し・通知・確認の続きをすべて含めて）', () => {
    const channels = [
      ...endpoints.map((e) => e.channel),
      ...Object.keys(contract.events).map(eventChannelOf),
      CONFIRM_CHANNEL,
    ];
    expect(new Set(channels).size).toBe(channels.length);
  });

  it('確認を求めうるのは command だけ（読み取りは確認を求めない）', () => {
    const wrong = endpoints.filter((e) => e.endpoint.confirmable && e.endpoint.kind !== 'command');
    expect(wrong.map((e) => e.channel)).toEqual([]);
  });

  it('セッションに属する呼び出しは、入力に session を持つ（タブを閉じたときに止められる）', () => {
    // セッションに属さない機能。ここに無い機能の呼び出しは、すべて session を受け取る
    const global = new Set(['app', 'clone', 'diagnostics', 'update', 'layout']);
    const sessionFree = new Set([
      channelOf('settings', 'get'),
      channelOf('settings', 'update'),
      channelOf('settings', 'pickFile'),
      channelOf('session', 'pickAndCreate'),
      channelOf('session', 'list'),
      channelOf('session', 'reorder'),
      // 全タブの抱えているものを手放す（どのタブのものかを問わない）
      channelOf('unity', 'release'),
      channelOf('excel', 'release'),
    ]);
    const missing = endpoints
      .filter((e) => !global.has(e.feature) && !sessionFree.has(e.channel))
      .filter((e) => !takesSession(e.endpoint.input))
      .map((e) => e.channel);
    expect(missing).toEqual([]);
  });

  it('橋は契約どおりの形になり、下回りにはチャネル名と入力だけが渡る', async () => {
    const calls: { channel: string; input: unknown }[] = [];
    const subscribed: string[] = [];
    const bridge = createBridge({
      invoke: (channel, input) => {
        calls.push({ channel, input });
        return Promise.resolve({ ok: true, value: null });
      },
      subscribe: (channel) => {
        subscribed.push(channel);
        return () => undefined;
      },
    });

    await bridge.stash.drop({ session: 's1', stash: { index: 0, oid: 'a'.repeat(40) } });
    await bridge.app.getInfo();
    await bridge.confirm('token-1');
    bridge.on.cloneProgress(() => undefined);

    expect(calls).toEqual([
      { channel: 'call:stash.drop', input: { session: 's1', stash: { index: 0, oid: 'a'.repeat(40) } } },
      // 入力の無い呼び出しは、空のオブジェクトを送る（受ける側の検査を 1 通りにする）
      { channel: 'call:app.getInfo', input: {} },
      { channel: CONFIRM_CHANNEL, input: 'token-1' },
    ]);
    expect(subscribed).toEqual(['event:cloneProgress']);

    // 橋に並ぶ関数は、契約の呼び出しと 1 対 1
    const exposed = Object.entries(bridge)
      .filter(([feature]) => feature !== 'on' && feature !== 'confirm')
      .flatMap(([feature, group]) => Object.keys(group as object).map((name) => channelOf(feature, name)));
    expect(exposed.sort()).toEqual(endpoints.map((e) => e.channel).sort());
    expect(Object.keys(bridge.on).sort()).toEqual(Object.keys(contract.events).sort());
  });
});

/**
 * その入力が session を受け取るか。session に型の違う値を入れて、そこで落ちるかで見分ける
 * （スキーマは欄の一覧を外に出していないので、振る舞いで調べる）。
 */
function takesSession(schema: Schema<unknown>): boolean {
  const result = schema.parse({ session: 1 }, '');
  return !result.ok && result.path === 'session';
}

describe('境界のファイル', () => {
  const preload = read('packages/preload/src/index.ts');

  it('preload は契約から橋を組むだけで、チャネル名を書かない', () => {
    expect(preload).toContain('createBridge(');
    expect(preload).not.toMatch(/['"`](call|event):/);
    // 公開するのは橋 1 つだけ
    expect(preload.match(/exposeInMainWorld\(/g)).toHaveLength(1);
  });

  it('renderer の出口は electron も Node 組み込みも import していない', () => {
    const source = read('packages/renderer/src/bridge.ts');
    expect(source).not.toContain("from 'electron'");
    expect(source).not.toContain("from 'node:");
  });
});
