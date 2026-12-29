/** main から流し込まれるバイト列。1 塊を読み終えて次を求めた時点で、main へ「次をください」と返す。 */
export interface StreamReader extends AsyncIterable<Uint8Array> {
  /** 読み終えた後に見る。偽なら「その版にそのファイルが無い」。 */
  readonly found: boolean;
}

/** 作業スレッドの処理に渡るもの。 */
export interface MethodContext {
  /** main が流し込むバイト列を読む。 */
  stream(id: number): StreamReader;
  /** 流し込みを最後まで読む。main が「その版には無い」と言ってきたら null。 */
  readAll(id: number): Promise<Buffer | null>;
}
