import { describe, expect, it } from 'vitest';
import type { FtErrorDto, Result } from '@feathertree/ipc';
import { deferred, flush, type Deferred } from '@feathertree/testkit/async';
import { Resource } from '../src/lib/resource.svelte.js';

/*
 * 取得の状態を扱う部品（docs/08-refactor-plan.md 4.5）。
 *
 * 応答の順番は `deferred` で手で決める（実時間の遅延に頼らない）。
 */

interface Call {
  readonly key: string;
  readonly signal: AbortSignal;
  readonly reply: Deferred<Result<string>>;
}

function setup() {
  const calls: Call[] = [];
  const errors: FtErrorDto[] = [];
  const resource = new Resource<string, string>({
    fetch: (key, signal) => {
      const reply = deferred<Result<string>>();
      calls.push({ key, signal, reply });
      return reply.promise;
    },
    onError: (error) => errors.push(error),
  });
  const ok = (value: string): Result<string> => ({ ok: true, value });
  const fail = (kind: FtErrorDto['kind'], message = '失敗'): Result<string> => ({ ok: false, error: { kind, message } });
  return { resource, calls, errors, ok, fail };
}

describe('Resource', () => {
  it('求めたものを取りに行き、届いたら出す', async () => {
    const { resource, calls, ok } = setup();

    const pending = resource.ensure('a');
    expect(resource.loading).toBe(true);
    expect(resource.shows('a')).toBe(false);

    calls[0]?.reply.resolve(ok('A'));
    await pending;

    expect(resource.value).toBe('A');
    expect(resource.loading).toBe(false);
    expect(resource.shows('a')).toBe(true);
    expect(resource.error).toBeNull();
  });

  it('出しているもの・取りに行っている最中のものを求められても、二重に取りに行かない', async () => {
    const { resource, calls, ok } = setup();

    const first = resource.ensure('a');
    void resource.ensure('a');
    expect(calls).toHaveLength(1);

    calls[0]?.reply.resolve(ok('A'));
    await first;
    await resource.ensure('a');
    expect(calls).toHaveLength(1);
  });

  it('遅れて届いた古い応答は、新しい選択の中身を上書きしない', async () => {
    const { resource, calls, ok } = setup();

    const first = resource.ensure('a');
    const second = resource.ensure('b');
    // 新しい要求を出した時点で、前の要求は止めてよいと伝わっている
    expect(calls[0]?.signal.aborted).toBe(true);

    // b が先、a が後に届く
    calls[1]?.reply.resolve(ok('B'));
    await second;
    calls[0]?.reply.resolve(ok('A'));
    await first;

    expect(resource.value).toBe('B');
    expect(resource.shows('b')).toBe(true);
    expect(resource.loading).toBe(false);
  });

  it('古い応答が先に届いても、読み込み中の表示は新しい要求が終わるまで消えない', async () => {
    const { resource, calls, ok } = setup();

    const first = resource.ensure('a');
    const second = resource.ensure('b');
    calls[0]?.reply.resolve(ok('A'));
    await first;

    expect(resource.loading).toBe(true);
    expect(resource.value).toBeNull();

    calls[1]?.reply.resolve(ok('B'));
    await second;
    expect(resource.loading).toBe(false);
    expect(resource.value).toBe('B');
  });

  it('同じものの読み直しでは「読み込み中」に差し替えず、古い中身を出したまま取り直す', async () => {
    const { resource, calls, ok } = setup();
    const first = resource.ensure('a');
    calls[0]?.reply.resolve(ok('A1'));
    await first;

    const again = resource.reload('a');
    expect(resource.loading).toBe(false);
    expect(resource.value).toBe('A1');
    expect(resource.shows('a')).toBe(true);

    calls[1]?.reply.resolve(ok('A2'));
    await again;
    expect(resource.value).toBe('A2');
  });

  it('別のものを求めたら、届くまでは前の中身を「そのもの」としては見せない', async () => {
    const { resource, calls, ok } = setup();
    const first = resource.ensure('a');
    calls[0]?.reply.resolve(ok('A'));
    await first;

    const second = resource.ensure('b');
    expect(resource.loading).toBe(true);
    // 中身は残っているが、b のものではない（表示側は shows を見て読み込み中にする）
    expect(resource.shows('b')).toBe(false);
    expect(resource.shows('a')).toBe(true);

    calls[1]?.reply.resolve(ok('B'));
    await second;
    expect(resource.shows('b')).toBe(true);
  });

  it('世代の印が変わっていれば、同じものでも取り直す', async () => {
    const { resource, calls, ok } = setup();
    const first = resource.ensure('a', 'rev1');
    calls[0]?.reply.resolve(ok('A1'));
    await first;

    await resource.ensure('a', 'rev1');
    expect(calls).toHaveLength(1);

    const again = resource.ensure('a', 'rev2');
    expect(calls).toHaveLength(2);
    // 同じものなので、取り直しの間も前の中身を出したまま
    expect(resource.loading).toBe(false);
    expect(resource.value).toBe('A1');
    calls[1]?.reply.resolve(ok('A2'));
    await again;
    expect(resource.value).toBe('A2');
  });

  it('取れなかったことは error に残り、中身が無いことと区別できる。選び直せば再試行になる', async () => {
    const { resource, calls, errors, ok, fail } = setup();
    const first = resource.ensure('a');
    calls[0]?.reply.resolve(fail('git-failed', '読めません'));
    await first;

    expect(resource.value).toBeNull();
    expect(resource.error?.message).toBe('読めません');
    expect(resource.shows('a')).toBe(true);
    expect(errors).toHaveLength(1);

    const retry = resource.ensure('a');
    expect(calls).toHaveLength(2);
    calls[1]?.reply.resolve(ok('A'));
    await retry;
    expect(resource.error).toBeNull();
    expect(resource.value).toBe('A');
  });

  it('main が止めた要求（cancelled）は失敗にしない', async () => {
    const { resource, calls, errors, ok, fail } = setup();
    const first = resource.ensure('a');
    calls[0]?.reply.resolve(ok('A'));
    await first;

    const again = resource.reload('a');
    calls[1]?.reply.resolve(fail('cancelled'));
    await again;

    expect(resource.value).toBe('A');
    expect(resource.error).toBeNull();
    expect(errors).toHaveLength(0);
  });

  it('追い越された要求の失敗は知らせない', async () => {
    const { resource, calls, errors, ok, fail } = setup();
    const first = resource.ensure('a');
    const second = resource.ensure('b');
    calls[0]?.reply.resolve(fail('git-failed'));
    await first;
    calls[1]?.reply.resolve(ok('B'));
    await second;

    expect(errors).toHaveLength(0);
    expect(resource.error).toBeNull();
  });

  it('取得が例外を投げても、失敗として扱う', async () => {
    const { resource, calls } = setup();
    const first = resource.ensure('a');
    calls[0]?.reply.reject(new Error('橋が壊れた'));
    await first;
    expect(resource.error).toEqual({ kind: 'internal', message: '橋が壊れた' });
    expect(resource.loading).toBe(false);
  });

  it('何も選んでいない（null）なら中身を手放し、飛んでいる要求を無効にする', async () => {
    const { resource, calls, ok } = setup();
    const first = resource.ensure('a');
    await resource.ensure(null);
    expect(calls[0]?.signal.aborted).toBe(true);
    expect(resource.loading).toBe(false);

    calls[0]?.reply.resolve(ok('A'));
    await first;
    await flush();
    expect(resource.value).toBeNull();
    expect(resource.shows('a')).toBe(false);
  });

  it('操作の応答に載っていた中身は、取りに行かずに差し替えられる', async () => {
    const { resource, calls } = setup();
    resource.adopt('list', 'L1', 'rev3');
    expect(resource.value).toBe('L1');
    expect(resource.shows('list')).toBe(true);

    await resource.ensure('list', 'rev3');
    expect(calls).toHaveLength(0);
  });
});
