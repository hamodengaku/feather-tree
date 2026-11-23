/**
 * 非同期の仕事を、頼まれた順に 1 つずつ実行する列。
 *
 * 土台としての意図: 「同じものを書き換える仕事」を重ねて走らせない。前の仕事が終わってから次を始めるので、
 * 後から頼んだ仕事が先に頼んだ仕事の結果を踏み潰すことが無い。
 *
 * - 前の仕事が失敗しても列は止まらない（失敗はその仕事を頼んだ側にだけ返る）
 * - 列の中から同じ列へ頼むと、自分が終わるのを自分で待つことになる（デッドロック）。
 *   列に入った仕事の中では、列を通さない口を使うこと
 */
export class SerialQueue {
  #tail: Promise<void> = Promise.resolve();
  #waiting = 0;

  /** 仕事を列に入れる。返る Promise は、その仕事の結果（失敗ならその失敗）で決まる。 */
  run<T>(task: () => Promise<T>): Promise<T> {
    this.#waiting += 1;
    const result = this.#tail.then(task);
    // 列の後ろは、成功でも失敗でも「終わった」ことだけを覚える
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    void this.#tail.then(() => {
      this.#waiting -= 1;
    });
    return result;
  }

  /** 実行中と待ちの仕事の数。 */
  get size(): number {
    return this.#waiting;
  }
}
