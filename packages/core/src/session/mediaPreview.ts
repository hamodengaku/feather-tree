/*
 * 画像・音声のプレビュー（決定 37）。読み取りは決定 36 の流れ（作業スレッド）に載せる。
 *
 * ここが決めるのは「どの版を、どこから読むか」と「いつ手放すか」。中身そのものは main にも載せない
 * （main の `ft-media:` の応答が、ファイルから少しずつ読む）。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { assertInsideRoot, assertRealPathInsideRoot } from '@feathertree/base-core';
import { mediaKindOf, type MediaKind } from '@feathertree/domain';
import {
  GitCancelledError,
  GitCommandError,
  classifyGitFailure,
  streamIndexBlobFiltered,
  type DiffSide,
  type GitContext,
} from '@feathertree/git';
import { withDocument } from '../document/client.js';
import type { OpenDocumentPort } from '../document/protocol.js';
import type { MediaInspection } from '../media/inspect.js';

/** 表示できる中身。`file` は renderer へ渡さない。 */
export interface MediaContent {
  /** `ft-media:` の URL に載せる、使い捨ての番号。 */
  readonly id: string;
  /** 中身のあるファイルの絶対パス。 */
  readonly file: string;
  /** `file` がこのアプリの書いた一時ファイルか（手放すときに消す）。 */
  readonly temporary: boolean;
  readonly mime: string;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly fingerprint: string;
}

export type MediaState =
  | { readonly state: 'ok'; readonly content: MediaContent }
  /** LFS の実体を取り出せない（git-lfs が無い・ダウンロードに失敗した）。`detail` は git の言い分。 */
  | { readonly state: 'lfs-failed'; readonly detail: string }
  | Exclude<MediaInspection, { state: 'ok' }>;

export type MediaPreview = { readonly path: string; readonly kind: MediaKind } & MediaState;

export interface MediaSourceSession {
  readonly root: string;
  context(signal?: AbortSignal): GitContext;
  /** git ではない作業を実行ログに載せる包み。 */
  activity<T>(args: readonly string[], run: () => Promise<T>): Promise<T>;
}

const SPOOL_NAME = /^media-(\d+)-[0-9a-f]+[.]bin$/;

/**
 * セッション 1 つぶんのプレビュー。**最新の 1 件だけ**を持つ。
 * 新しい要求は前の要求を（git と作業スレッドごと）止める。
 */
export class MediaPreviews {
  readonly #source: MediaSourceSession;
  readonly #openPort: OpenDocumentPort | undefined;
  #running: AbortController | null = null;
  #held: { readonly key: string; readonly content: MediaContent } | null = null;

  constructor(source: MediaSourceSession, openPort: OpenDocumentPort | undefined) {
    this.#source = source;
    this.#openPort = openPort;
  }

  /** 番号から中身を引く。手放していれば null。 */
  find(id: string): MediaContent | null {
    return this.#held?.content.id === id ? this.#held.content : null;
  }

  async open(path: string, side: DiffSide, signal?: AbortSignal): Promise<MediaPreview> {
    const kind = mediaKindOf(path);
    if (kind === null) throw new Error('画像・音声のファイルではありません: ' + path);
    const key = side + ':' + path;

    this.#running?.abort();
    const own = new AbortController();
    this.#running = own;
    const relay = (): void => own.abort();
    signal?.addEventListener('abort', relay, { once: true });
    if (signal?.aborted === true) own.abort();
    // 別のファイルのものは先に手放す。同じファイルの読み直しでは、届くまで前のものを使い続けられるようにする
    if (this.#held !== null && this.#held.key !== key) void this.#drop();

    try {
      const state = await this.#read(kind, path, side, own.signal);
      if (own.signal.aborted) {
        if (state.state === 'ok') void removeSpool(state.content);
        throw new GitCancelledError();
      }
      if (state.state !== 'ok') {
        void this.#drop();
        return { path, kind, ...state };
      }
      return { path, kind, state: 'ok', content: this.#hold(key, state.content) };
    } finally {
      signal?.removeEventListener('abort', relay);
      if (this.#running === own) this.#running = null;
    }
  }

  /** 走っている読み取りを止め、持っているものを手放す。戻り値は一時ファイルを消し終えた合図。 */
  release(): Promise<void> {
    this.#running?.abort();
    this.#running = null;
    return this.#drop();
  }

  /** 中身が前と同じなら番号を替えない（替えると再生が先頭に戻る）。 */
  #hold(key: string, content: MediaContent): MediaContent {
    const held = this.#held;
    if (held !== null && held.key === key && held.content.fingerprint === content.fingerprint) {
      if (held.content.file !== content.file) void removeSpool(content);
      return held.content;
    }
    void this.#drop();
    this.#held = { key, content };
    return content;
  }

  #drop(): Promise<void> {
    const held = this.#held;
    this.#held = null;
    return held === null ? Promise.resolve() : removeSpool(held.content);
  }

  async #read(kind: MediaKind, path: string, side: DiffSide, signal: AbortSignal): Promise<MediaState> {
    const { root } = this.#source;
    assertInsideRoot(root, path);
    if (side === 'staged') return this.#readIndex(kind, path, signal);

    // OS のファイルをそのまま辿るので、リンク越しにリポジトリの外を指していないかを確かめる
    const file = await assertRealPathInsideRoot(root, join(root, path));
    const result = await this.#source.activity(['read-worktree', path], () =>
      withDocument(this.#port(), signal, (doc) => doc.call('media.inspect', { media: kind, source: { kind: 'file', path: file } })),
    );
    return toState(result, file, false);
  }

  /** 対応表 #53。git の出力を作業スレッドへ流し、一時ファイルに書いてもらう。 */
  async #readIndex(kind: MediaKind, path: string, signal: AbortSignal): Promise<MediaState> {
    const ctx = this.#source.context(signal);
    await mkdir(ctx.tempDir, { recursive: true });
    const spool = join(ctx.tempDir, `media-${String(process.pid)}-${randomBytes(8).toString('hex')}.bin`);
    try {
      const result = await withDocument(this.#port(), signal, (doc) =>
        doc.feed(
          (push) => streamIndexBlobFiltered(ctx, path, push),
          (stream) => doc.call('media.inspect', { media: kind, source: { kind: 'stream', stream, spool } }),
        ),
      );
      const state = toState(result, spool, true);
      if (state.state !== 'ok') await removeFile(spool);
      return state;
    } catch (err) {
      await removeFile(spool);
      if (err instanceof GitCommandError && classifyGitFailure(err.stderr).includes('filter-or-lfs-trouble')) {
        return { state: 'lfs-failed', detail: err.stderr.trim() };
      }
      throw err;
    }
  }

  #port(): ReturnType<OpenDocumentPort> {
    if (this.#openPort === undefined) throw new Error('作業スレッドが用意されていません。');
    return this.#openPort();
  }
}

function toState(result: MediaInspection, file: string, temporary: boolean): MediaState {
  if (result.state !== 'ok') return result;
  const { mime, bytes, width, height, fingerprint } = result;
  return { state: 'ok', content: { id: randomUUID(), file, temporary, mime, bytes, width, height, fingerprint } };
}

function removeSpool(content: MediaContent): Promise<void> {
  return content.temporary ? removeFile(content.file) : Promise.resolve();
}

/** 消せなくても失敗にしない（残っても、次の起動時に片付ける）。 */
async function removeFile(path: string): Promise<void> {
  // 強制終了した作業スレッドのハンドルが閉じるまで、Windows では少しの間消せないことがある
  await rm(path, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
}

/**
 * 異常終了で残った一時ファイルを片付ける。起動時に 1 回だけ呼ぶ。
 * **書いたプロセスがもう居ないものだけ**を消す（複数起動しているときに、相手が表示中のものを消さない）。
 */
export async function removeOrphanedMedia(tempDir: string): Promise<void> {
  const names = await readdir(tempDir).catch(() => [] as string[]);
  for (const name of names) {
    const pid = SPOOL_NAME.exec(name)?.[1];
    if (pid === undefined || isRunning(Number(pid))) continue;
    await removeFile(join(tempDir, name));
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // 権限が無くて調べられないのは、居るということ
    return (err as { code?: unknown }).code === 'EPERM';
  }
}
