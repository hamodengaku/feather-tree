import type { FtErrorDto, Result } from '@feathertree/ipc';

/**
 * main から取ってくる値 1 つぶんの状態（docs/08-refactor-plan.md 4.5）。
 *
 * 「選んだものの中身を取りに行き、届いたら出す」は、差分・コミットの詳細・stash の詳細・Unity・Excel の
 * どれでも同じ形をしている。以前はそれぞれが世代カウンタ・読み込み中のフラグ・「いま出しているのは
 * どれの中身か」を別々に持ち、同じ注意書きを繰り返していた。規則はここ 1 か所に置く。
 *
 * 守ること:
 *   - **最後に求めたものだけを採る。** 追い越された要求の応答は捨てる（遅れて届いた古い応答で、
 *     新しい選択の中身を上書きしない）
 *   - **同じものの読み直しでは「読み込み中」に差し替えない。** 古い中身を出したまま裏で取り直す
 *     （差し替えると中身が縮んでスクロールが先頭へ戻る）
 *   - **取れなかったことと、中身が無いことを区別する。** 失敗は `error` に残す
 *   - **同じものを二重に取りに行かない。** 出しているものを求められても何もしない。取りに行っている最中の
 *     ものを求められたら、二重には取らずに、その取得が終わるのを待つ
 *
 * `$effect` を使わない。いつ取りに行くかは持ち主（ストア）が決めて `ensure` を呼ぶ。
 * だからブラウザ無しで（偽の橋で）テストできる。
 */
export interface ResourceOptions<K, T> {
  /** 取得する。`signal` は、新しい要求に追い越されたとき・手放されたときに引かれる。 */
  readonly fetch: (key: K, signal: AbortSignal) => Promise<Result<T>>;
  /** 鍵の同一性。既定は JSON にした文字列の一致（鍵は小さな値の組である前提）。 */
  readonly keyOf?: (key: K) => string;
  /**
   * 取得の失敗を知らせる先（失敗の履歴など）。追い越された要求の失敗と、
   * main が止めた要求（`cancelled`）は知らせない。
   */
  readonly onError?: (error: FtErrorDto, key: K) => void;
  /**
   * 取れた中身が**自分の世代を知っている**とき、その印を返す。渡すと、求めたときの印ではなくこの印で覚える。
   *
   * 取りに行っている間に main が先へ進むと、求めた印より新しい中身が届く。求めた印のまま覚えると、
   * 次に（新しい印で）求められたときに、もう持っている中身を取り直してしまう。
   */
  readonly stampOf?: (value: T) => string;
}

export class Resource<K, T> {
  readonly #fetch: ResourceOptions<K, T>['fetch'];
  readonly #keyOf: (key: K) => string;
  readonly #onError: ((error: FtErrorDto, key: K) => void) | undefined;
  readonly #stampOf: ((value: T) => string) | undefined;

  /**
   * 最後に取れた中身。`shows(key)` が偽の間は、前に求めていたものの中身が残っていることがある。
   *
   * **中身は書き換えない**（丸ごと差し替えるだけ）ので、深くは監視しない。十数万ノードのヒエラルキーを
   * 1 つずつ監視の対象にすると、並べるだけで画面が止まる（決定 36）。
   */
  value = $state.raw<T | null>(null);
  /** 直近の取得の失敗。成功すれば null に戻る。 */
  error = $state<FtErrorDto | null>(null);
  /** 「読み込み中」を出すべきか。同じものの読み直しでは立てない。 */
  loading = $state(false);

  /** `value`（か `error`）が、どの鍵のものか。 */
  #shownKey = $state<string | null>(null);
  /** `value` を取ったときの世代の印。 */
  #shownStamp: string | null = null;
  /** いま取りに行っている鍵と印。取りに行っていなければ null。 */
  #pendingKey: string | null = null;
  #pendingStamp: string | null = null;
  /** いま飛んでいる取得。同じものを求められたら、これを待つ。 */
  #inFlight: Promise<void> | null = null;
  /** 要求の世代。描画に使わないので反応的にしない。 */
  #seq = 0;
  #abort: AbortController | null = null;

  constructor(options: ResourceOptions<K, T>) {
    this.#fetch = options.fetch;
    this.#keyOf = options.keyOf ?? ((key) => JSON.stringify(key));
    this.#onError = options.onError;
    this.#stampOf = options.stampOf;
  }

  /**
   * いま出ている中身（か失敗）が、その鍵のものか。
   *
   * 偽の間、表示側は中身を出さずに「読み込み中…」にする。前に求めていたものの中身を 1 フレームでも
   * 見せると、見出し（いま選んでいるもの）と本文が食い違う。
   */
  shows(key: K | null): boolean {
    return key !== null && this.#shownKey === this.#keyOf(key);
  }

  /**
   * その鍵の中身が要る、と伝える。必要なときだけ取りに行く。
   *
   * @param key 求めるもの。null なら「何も選んでいない」で、中身を手放す
   * @param stamp 世代の印（セッションのスライスの世代など）。同じ鍵でも印が変わっていれば取り直す。
   *   印を使わない呼び出しは省いてよい（同じ鍵なら取り直さない）
   */
  async ensure(key: K | null, stamp = ''): Promise<void> {
    if (key === null) {
      this.clear();
      return;
    }
    const id = this.#keyOf(key);
    /*
     * 取りに行っている最中。二重には取らないが、届くまでは待つ——待たずに戻ると、呼び出し側は
     * 「読み直しが済んだ」と受け取り、中身が届く前に読み込みの帯を下ろしてしまう
     */
    if (this.#pendingKey === id && this.#pendingStamp === stamp) {
      await this.#inFlight;
      return;
    }
    // もう出している
    if (this.#pendingKey === null && this.#shownKey === id && this.#shownStamp === stamp && this.error === null) return;
    await this.#load(key, id, stamp);
  }

  /** その鍵の中身を取り直す（出しているものでも）。同じ鍵なら、古い中身を出したまま裏で取り直す。 */
  async reload(key: K, stamp = ''): Promise<void> {
    await this.#load(key, this.#keyOf(key), stamp);
  }

  /** 中身を手放し、飛んでいる要求を無効にする。 */
  clear(): void {
    this.#seq += 1;
    this.#abort?.abort();
    this.#abort = null;
    this.#pendingKey = null;
    this.#pendingStamp = null;
    this.#shownKey = null;
    this.#shownStamp = null;
    this.value = null;
    this.error = null;
    this.loading = false;
  }

  /** 取ってきた中身を、取りに行かずにその場で差し替える（操作の応答に新しい中身が載っているとき）。 */
  adopt(key: K, value: T, stamp = ''): void {
    this.#seq += 1;
    this.#abort?.abort();
    this.#abort = null;
    this.#pendingKey = null;
    this.#pendingStamp = null;
    this.#shownKey = this.#keyOf(key);
    this.#shownStamp = stamp;
    this.value = value;
    this.error = null;
    this.loading = false;
  }

  #load(key: K, id: string, stamp: string): Promise<void> {
    const run = this.#run(key, id, stamp);
    this.#inFlight = run;
    return run;
  }

  async #run(key: K, id: string, stamp: string): Promise<void> {
    const seq = (this.#seq += 1);
    // 前の要求は追い越された。main 側の処理も止められるなら止める
    this.#abort?.abort();
    const abort = new AbortController();
    this.#abort = abort;
    this.#pendingKey = id;
    this.#pendingStamp = stamp;
    // 同じものの読み直しでは「読み込み中」に差し替えない
    if (this.#shownKey !== id) this.loading = true;

    let result: Result<T>;
    try {
      result = await this.#fetch(key, abort.signal);
    } catch (err) {
      result = {
        ok: false,
        error: { kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' },
      };
    }

    // 追い越された要求の応答は捨てる（読み込み中の表示も、新しい要求のものなので触らない）
    if (seq !== this.#seq) return;
    this.#abort = null;
    this.#pendingKey = null;
    this.#pendingStamp = null;
    this.loading = false;

    // main が止めた要求（最新の要求だけを生かす取得）は失敗ではない。出しているものはそのままにする
    if (!result.ok && result.error.kind === 'cancelled') return;

    this.#shownKey = id;
    this.#shownStamp = stamp;
    if (result.ok) {
      if (this.#stampOf !== undefined) this.#shownStamp = this.#stampOf(result.value);
      this.value = result.value;
      this.error = null;
      return;
    }
    this.value = null;
    this.error = result.error;
    this.#onError?.(result.error, key);
  }
}
