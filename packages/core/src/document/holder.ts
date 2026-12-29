/*
 * 「作業スレッドで開いたファイルを、セッションにつき 1 つだけ持つ」の共通の部品（決定 36）。
 * Unity のビュー（session/unityViews.ts）と Excel の比較（session/excelViews.ts）が使う。
 */

import { GitCancelledError } from '@feathertree/git';
import { DocumentClient } from './client.js';
import type { OpenDocumentPort } from './protocol.js';

/** 開いているファイル 1 つ。形式ごとの問い合わせは、これを継いで足す。 */
export class DocumentHandle {
  /**
   * 読み始めたときの作業ツリーの世代（status を取り直しても、作業ツリーへ書いても進む）。これが進んだら作り直す。
   * null はコミットの中身（決定 38）。変わらないので、世代が進んでも使い続ける。
   */
  readonly worktreeRev: number | null;
  /** 中身を持たない（対象外・展開できない）なら null。 */
  protected readonly client: DocumentClient | null;
  #writing = 0;
  #closed = false;

  constructor(worktreeRev: number | null, client: DocumentClient | null) {
    this.worktreeRev = worktreeRev;
    this.client = client;
  }

  /** まだ答えられるか。作業スレッドが落ちていれば偽（次に求められたら読み直す）。 */
  get alive(): boolean {
    return this.client?.alive ?? true;
  }

  /** その世代でも、まだ使えるか。 */
  isCurrent(worktreeRev: number): boolean {
    return this.worktreeRev === null || this.worktreeRev === worktreeRev;
  }

  /** 書き出しの間は、別のファイルを選ばれても作業スレッドを止めない（決定 36）。 */
  async whileWriting<T>(run: () => Promise<T>): Promise<T> {
    this.#writing += 1;
    try {
      return await run();
    } finally {
      this.#writing -= 1;
      if (this.#closed) this.close();
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#writing === 0) void this.client?.close();
  }
}

interface Opening<H> {
  readonly key: string;
  readonly abort: AbortController;
  readonly promise: Promise<H>;
}

/**
 * **1 件だけ**を持つ入れ物。
 * 別のものを求められたら、前の読み取りと解析を（git と作業スレッドごと）止める。
 */
export class DocumentHolder<H extends DocumentHandle> {
  readonly #source: { readonly worktreeRev: number };
  readonly #openPort: OpenDocumentPort | undefined;
  #held: { readonly key: string; readonly handle: H } | null = null;
  #opening: Opening<H> | null = null;

  constructor(source: { readonly worktreeRev: number }, openPort: OpenDocumentPort | undefined) {
    this.#source = source;
    this.#openPort = openPort;
  }

  get current(): H | null {
    return this.#held?.handle ?? null;
  }

  /** `key` が同じ間は同じものを返す。違えば `build` で作る。読んでいる最中なら、二重に読まずに待つ。 */
  async open(key: string, build: (signal: AbortSignal) => Promise<H>, signal?: AbortSignal): Promise<H> {
    if (this.#held?.key === key && this.#held.handle.alive) return this.#held.handle;
    const opening = this.#opening?.key === key ? this.#opening : this.#start(key, build);

    const relay = (): void => opening.abort.abort();
    signal?.addEventListener('abort', relay, { once: true });
    if (signal?.aborted === true) relay();
    try {
      return await opening.promise;
    } finally {
      signal?.removeEventListener('abort', relay);
    }
  }

  /** 手放す。読み取りと解析の途中でも止める。 */
  release(): void {
    this.#opening?.abort.abort();
    this.#opening = null;
    this.#drop();
  }

  /** 世代が進んで使えなくなったものを手放す（次に見るまで抱えたままにしない）。 */
  dropStale(): void {
    if (this.#held !== null && !this.#held.handle.isCurrent(this.#source.worktreeRev)) this.#drop();
  }

  /**
   * 作業スレッドを立てて `run` に渡す（`build` の中から使う）。`signal` が引かれたらスレッドごと止める
   * （同期の解析の途中でも止まる）。失敗したらスレッドを残さない。成功したら、閉じるのは受け取った側。
   */
  async withClient(signal: AbortSignal, run: (client: DocumentClient) => Promise<H>): Promise<H> {
    if (this.#openPort === undefined) throw new Error('作業スレッドが用意されていません。');
    if (signal.aborted) throw new GitCancelledError();
    const client = new DocumentClient(this.#openPort());
    const stop = (): void => void client.close();
    signal.addEventListener('abort', stop, { once: true });
    try {
      return await run(client);
    } catch (err) {
      void client.close();
      throw err;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  #drop(): void {
    this.#held?.handle.close();
    this.#held = null;
  }

  #start(key: string, build: (signal: AbortSignal) => Promise<H>): Opening<H> {
    // 先に捨てる。組み立てに失敗しても古いものが残らないようにする
    this.release();
    const abort = new AbortController();
    const finish = (): void => {
      if (this.#opening?.abort === abort) this.#opening = null;
    };
    const promise = build(abort.signal).then(
      (handle) => {
        if (abort.signal.aborted) {
          handle.close();
          finish();
          throw new GitCancelledError();
        }
        this.#held = { key, handle };
        finish();
        return handle;
      },
      (err: unknown) => {
        finish();
        throw abort.signal.aborted ? new GitCancelledError() : err;
      },
    );
    // 待っていた呼び出しが先に居なくなっても、取りこぼした失敗として扱わせない
    promise.catch(() => undefined);
    const opening = { key, abort, promise };
    this.#opening = opening;
    return opening;
  }
}
