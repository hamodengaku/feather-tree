import { GitCancelledError } from '@feathertree/git';
import type { DocumentPort, InputOf, MethodName, OutputOf } from './protocol.js';

/** 作業スレッドの中での失敗、または作業スレッドそのものが落ちたこと。 */
export class DocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentError';
  }
}

/** 作業スレッドへ流し込む口。`write` は相手が受け取るまで済まない（速い側が溜め込まない）。 */
export interface DocumentStream {
  /** 依頼の入力に載せる番号。 */
  readonly id: number;
  write(bytes: Uint8Array): Promise<void>;
  end(found: boolean): void;
}

/** `send` が 1 回に渡す大きさ。 */
const SEND_BYTES = 1024 * 1024;

interface Waiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/**
 * 重いファイル 1 つぶんの作業スレッドを、main から使う口（決定 36）。
 *
 * **1 ファイル = 1 スレッド。** 中止は「途中でやめてもらう」のではなくスレッドごと止める
 * （`close`）。同期の解析の途中でも止まり、抱えていたメモリもまとめて戻る。
 */
export class DocumentClient {
  readonly #port: DocumentPort;
  readonly #calls = new Map<number, Waiter>();
  readonly #acks = new Map<number, Waiter>();
  #seq = 0;
  /** 使えなくなった理由。生きていれば null。 */
  #ended: Error | null = null;

  constructor(port: DocumentPort) {
    this.#port = port;
    port.onMessage((message) => {
      if (message.type === 'ack') {
        this.#take(this.#acks, message.stream)?.resolve(undefined);
        return;
      }
      const waiter = this.#take(this.#calls, message.id);
      if (message.type === 'result') waiter?.resolve(message.value);
      else waiter?.reject(new DocumentError(message.message));
    });
    port.onExit((error) => {
      this.#fail(new DocumentError(error?.message ?? 'ファイルを読む処理が途中で終了しました。'));
    });
  }

  /** まだ使えるか（閉じた・落ちた後は偽）。 */
  get alive(): boolean {
    return this.#ended === null;
  }

  call<M extends MethodName>(method: M, input: InputOf<M>): Promise<OutputOf<M>> {
    if (this.#ended !== null) return Promise.reject(this.#ended);
    const id = (this.#seq += 1);
    return new Promise<OutputOf<M>>((resolve, reject) => {
      this.#calls.set(id, { resolve: (value) => resolve(value as OutputOf<M>), reject });
      this.#port.post({ type: 'call', id, method, input });
    });
  }

  openStream(): DocumentStream {
    const id = (this.#seq += 1);
    return {
      id,
      write: (bytes) => {
        if (this.#ended !== null) return Promise.reject(this.#ended);
        return new Promise<void>((resolve, reject) => {
          this.#acks.set(id, { resolve: () => resolve(), reject });
          this.#port.post({ type: 'data', stream: id, bytes });
        });
      },
      end: (found) => {
        if (this.#ended === null) this.#port.post({ type: 'end', stream: id, found });
      },
    };
  }

  /**
   * git の出力などを流し込みながら依頼を 1 つ実行する。
   * `produce` は塊を `push` に渡し、「その版にあったか」を返す。どちらかが失敗したら、もう片方を待たない。
   */
  async feed<T>(
    produce: (push: (chunk: Uint8Array) => Promise<void>) => Promise<boolean>,
    consume: (stream: number) => Promise<T>,
  ): Promise<T> {
    const stream = this.openStream();
    const consumed = consume(stream.id);
    // 流し込む側の失敗を先に投げる場合があるので、こちらの失敗は取りこぼさないように受けておく
    consumed.catch(() => undefined);
    let found = false;
    try {
      found = await Promise.race([produce((chunk) => stream.write(chunk)), consumed.then(() => true)]);
    } finally {
      // 失敗しても終わりを伝える（片側が読めなくても、もう片側のためにスレッドを使い続けることがある）
      stream.end(found);
    }
    return consumed;
  }

  /** main が持っているバイト列を、少しずつ渡して置く（一度に複製すると、その間 main が止まる）。 */
  async send(slot: InputOf<'bytes.receive'>['slot'], bytes: Uint8Array): Promise<void> {
    await this.feed(
      async (push) => {
        for (let i = 0; i < bytes.length; i += SEND_BYTES) await push(bytes.subarray(i, i + SEND_BYTES));
        return true;
      },
      (stream) => this.call('bytes.receive', { slot, stream }),
    );
  }

  /** 手放す。待っている依頼は中止として終わる。 */
  async close(): Promise<void> {
    this.#fail(new GitCancelledError());
    await this.#port.terminate();
  }

  #take(from: Map<number, Waiter>, id: number): Waiter | undefined {
    const waiter = from.get(id);
    from.delete(id);
    return waiter;
  }

  #fail(error: Error): void {
    if (this.#ended !== null) return;
    this.#ended = error;
    const waiters = [...this.#calls.values(), ...this.#acks.values()];
    this.#calls.clear();
    this.#acks.clear();
    for (const waiter of waiters) waiter.reject(error);
  }
}

/**
 * 作業スレッドを 1 つ借りて `run` を実行し、終わったら返す。`signal` が引かれたら、その場でスレッドごと止める。
 */
export async function withDocument<T>(
  port: DocumentPort,
  signal: AbortSignal | undefined,
  run: (client: DocumentClient) => Promise<T>,
): Promise<T> {
  const client = new DocumentClient(port);
  const stop = (): void => void client.close();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (signal?.aborted === true) throw new GitCancelledError();
    return await run(client);
  } finally {
    signal?.removeEventListener('abort', stop);
    await client.close();
  }
}
