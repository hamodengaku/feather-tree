/**
 * 非同期の待ち合わせ（docs/08-refactor-plan.md R0）。
 *
 * テストが「30ms 待つ」のような実時間に頼ると、負荷のかかった環境で落ちる。
 * 待つ相手を明示できる道具だけを置く。
 */

/**
 * イベントループを 1 周させる。
 *
 * 解決済みの Promise の続き（マイクロタスク）と、既に積まれているタイマー 0 の処理が済むまで待つ。
 * `times` を増やすと、その回数だけ周回する（await が何段か続く処理を落ち着かせるとき）。
 */
export async function flush(times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * 条件が真になるまで、イベントループを周回して待つ。
 *
 * 実時間の長さではなく**周回の数**で打ち切るので、遅い環境でも条件さえ満たせば通る。
 * 満たさなければ理由つきで失敗する（黙って先へ進まない）。
 */
export async function waitUntil(
  condition: () => boolean,
  options: { readonly turns?: number; readonly describe?: string } = {},
): Promise<void> {
  const turns = options.turns ?? 200;
  for (let i = 0; i < turns; i += 1) {
    if (condition()) return;
    await flush();
  }
  if (condition()) return;
  throw new Error(`waitUntil: 条件が満たされませんでした（${options.describe ?? '説明なし'}）`);
}

/** 外から解決・拒否できる Promise。応答の順番を入れ替える検証に使う。 */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 実行ログの 1 件のうち、見出しを読むのに要る欄だけの形（base-core の CommandLogEntry が満たす）。 */
export interface CommandLogEntryLike {
  readonly args: readonly string[];
  readonly label?: readonly string[];
}

/**
 * 実行ログの 1 件の見出し。git の実行は記述子の見出し（label）、git ではない作業は args がそのまま見出し。
 * args は前置オプション（`--no-pager` など）から始まる実際の引数なので、見出しを確かめるテストはこちらを見る。
 */
export function logLabel(entry: CommandLogEntryLike): readonly string[] {
  return entry.label ?? entry.args;
}

/** 実行ログのうち、ここで使う分だけの形（base-core の CommandLog が満たす）。 */
export interface CommandLogLike {
  readonly size: number;
  recent(count: number): readonly CommandLogEntryLike[];
}

/**
 * f の間に実行ログへ載った記録の見出しの先頭語を、古い順に返す。
 * 実行ログの args は前置オプションを含む実際の引数なので、見出し（label）があればそちらの先頭語を使う。
 * 「この操作で git が何本走ったか」を確かめるのに使う。
 */
export async function loggedArgs<T>(
  log: CommandLogLike,
  f: () => Promise<T>,
): Promise<{ value: T; args: string[] }> {
  const before = log.size;
  const value = await f();
  const count = log.size - before;
  const added = count === 0 ? [] : [...log.recent(count)].reverse();
  return { value, args: added.map((entry) => logLabel(entry)[0] ?? '') };
}
