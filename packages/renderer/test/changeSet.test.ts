import { describe, expect, it } from 'vitest';
import type { CommitFileChangeDto, FileDiffDto, FtErrorDto, Result } from '@feathertree/ipc';
import { deferred, type Deferred } from '@feathertree/testkit/async';
import { ChangeSet } from '../src/state/changeSet.svelte.js';

/*
 * 「変更ファイルの一覧 + 選んだ 1 ファイルの diff」（state/changeSet.svelte.ts）。
 * コミットの詳細と stash の詳細が同じものを使う。応答の順番は `deferred` で手で決める。
 */

interface Pending<T> {
  readonly key: string;
  readonly reply: Deferred<Result<T>>;
}

function setup() {
  const files: Pending<readonly CommitFileChangeDto[]>[] = [];
  const diffs: Pending<FileDiffDto | null>[] = [];
  const errors: FtErrorDto[] = [];
  const set = new ChangeSet<{ readonly id: string }>({
    keyOf: (s) => s.id,
    files: (s) => {
      const reply = deferred<Result<readonly CommitFileChangeDto[]>>();
      files.push({ key: s.id, reply });
      return reply.promise;
    },
    diff: (s, path) => {
      const reply = deferred<Result<FileDiffDto | null>>();
      diffs.push({ key: s.id + ':' + path, reply });
      return reply.promise;
    },
    onError: (e) => errors.push(e),
  });
  const file = (path: string): CommitFileChangeDto => ({ status: 'M', path, origPath: null });
  const diff = (path: string): FileDiffDto => ({ path, oldPath: null, binary: false, hunks: [], truncated: false, hunkStageable: false });
  return { set, files, diffs, errors, file, diff };
}

describe('ChangeSet', () => {
  it('対象を選ぶと一覧を 1 回だけ取り、同じ対象を選び直しても取り直さない', async () => {
    const { set, files, file } = setup();
    const shown = set.show({ id: 'a' });
    expect(set.filesLoading).toBe(true);
    files[0]?.reply.resolve({ ok: true, value: [file('x.txt')] });
    await shown;
    expect(set.files.map((f) => f.path)).toEqual(['x.txt']);

    await set.show({ id: 'a' });
    expect(files).toHaveLength(1);
  });

  it('ファイルを選ぶと diff を取り、出しているファイルを選び直しても取り直さない', async () => {
    const { set, files, diffs, file, diff } = setup();
    const shown = set.show({ id: 'a' });
    files[0]?.reply.resolve({ ok: true, value: [file('x.txt')] });
    await shown;

    const picked = set.selectPath('x.txt');
    diffs[0]?.reply.resolve({ ok: true, value: diff('x.txt') });
    await picked;
    expect(set.diff?.path).toBe('x.txt');

    await set.selectPath('x.txt');
    expect(diffs).toHaveLength(1);
  });

  it('別の対象へ移ると、前の対象のファイル選択と diff を捨て、遅れて届いた前の一覧も採らない', async () => {
    const { set, files, diffs, file, diff } = setup();
    const first = set.show({ id: 'a' });
    files[0]?.reply.resolve({ ok: true, value: [file('x.txt')] });
    await first;
    const picked = set.selectPath('x.txt');
    diffs[0]?.reply.resolve({ ok: true, value: diff('x.txt') });
    await picked;

    const b = set.show({ id: 'b' });
    expect(set.selectedPath).toBeNull();
    expect(set.diff).toBeNull();
    const c = set.show({ id: 'c' });
    // b の応答が c より後に届く
    files[2]?.reply.resolve({ ok: true, value: [file('c.txt')] });
    files[1]?.reply.resolve({ ok: true, value: [file('b.txt')] });
    await Promise.all([b, c]);
    expect(set.subject).toEqual({ id: 'c' });
    expect(set.files.map((f) => f.path)).toEqual(['c.txt']);
  });

  it('取得の失敗は知らせる。失敗した diff は選び直すと再試行する', async () => {
    const { set, files, diffs, errors, file } = setup();
    const shown = set.show({ id: 'a' });
    files[0]?.reply.resolve({ ok: true, value: [file('x.txt')] });
    await shown;

    const picked = set.selectPath('x.txt');
    diffs[0]?.reply.resolve({ ok: false, error: { kind: 'internal', message: '読めません' } });
    await picked;
    expect(errors.map((e) => e.message)).toEqual(['読めません']);
    expect(set.diff).toBeNull();

    void set.selectPath('x.txt');
    expect(diffs).toHaveLength(2);
  });

  it('対象が無ければファイルを選べない。clear で畳む', async () => {
    const { set, files, diffs, file } = setup();
    await set.selectPath('x.txt');
    expect(diffs).toHaveLength(0);

    const shown = set.show({ id: 'a' });
    files[0]?.reply.resolve({ ok: true, value: [file('x.txt')] });
    await shown;
    set.clear();
    expect(set.subject).toBeNull();
    expect(set.files).toEqual([]);
    expect(set.selectedPath).toBeNull();
  });
});
