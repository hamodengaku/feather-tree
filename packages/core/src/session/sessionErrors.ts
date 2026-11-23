/*
 * セッションの操作が投げる、**意味を持ったエラー**。
 *
 * operations.ts（hunk・決定 30 の採用・stash）と excelConflict.ts（決定 34 の採用）の両方が投げる。
 * operations.ts に置いたままだと excelConflict.ts → operations.ts → repositorySession.ts → excelConflict.ts の
 * 循環になるので、ここに分けた（operations.ts からも従来どおり export する）。
 *
 * **ここは何も import しない。** UI へ返す種別への写像（policy/errorMapping.ts）がここを読むので、
 * セッションの実装を読むと循環する。
 */

/** 明示指定のパスが多すぎる（パスの束を往復させない。`00-decisions.md`「やらないこと」）。 */
export class TooManyPathsError extends Error {
  constructor(count: number, limit: number) {
    super(`明示指定できるパスは ${String(limit)} 件までです（指定: ${String(count)} 件）`);
    this.name = 'TooManyPathsError';
  }
}

/** 変更一覧をまだ取っていないのに、一覧を前提にした操作が来た。 */
export class NoSnapshotError extends Error {
  constructor() {
    super('変更一覧が未取得です。更新してからやり直してください。');
    this.name = 'NoSnapshotError';
  }
}

/**
 * renderer が指した stash が、いま git が持っているものと食い違っている（決定 31）。
 *
 * `StaleDiffError` と同じ思想だが、**取り違えたときの被害が段違い**なので独立させてある:
 * `stash@{n}` の n は drop / pop のたびにずれるので、一覧が古いまま `drop` を打つと
 * **別の stash が不可逆に消える**。適用の直前に #28 を打ち直し、
 * 「n 番目の oid が renderer の言う oid と同じか」を照合してから git を起動する。
 */
export class StaleStashError extends Error {
  constructor(
    message = '表示中の stash 一覧が古くなっています。一覧を更新してからやり直してください。',
  ) {
    super(message);
    this.name = 'StaleStashError';
  }
}

/**
 * View が表示していた diff が、ディスク上の実際の状態と食い違っている。
 *
 * 決定 14 によりファイル監視もポーリングもしないので、表示中の diff は古くなりうる。
 * 古い行番号のまま apply すると、git が文脈を頼りに**別の場所へ**当ててしまうため、
 * 適用の直前に取り直して照合する。
 */
export class StaleDiffError extends Error {
  constructor(message = '表示中の差分が古くなっています。一覧を更新してからやり直してください。') {
    super(message);
    this.name = 'StaleDiffError';
  }
}

/**
 * 未マージの解消で書こうとしたファイルが、status のスナップショットで未マージと報告されていない
 * （共通の門。session/conflict/gate.ts）。一覧が古いか、renderer の不具合・細工。
 */
export class NotUnmergedError extends Error {
  constructor() {
    super('このファイルは未マージではありません。一覧を更新してください。');
    this.name = 'NotUnmergedError';
  }
}

/**
 * 採用できない（マーカーの入れ子・閉じていない・バイナリ。Excel では削除された側・セル単位で採れない・未決定が残る）。
 *
 * 表示側もこの条件ではボタンを出さないので、ここへ来るのは食い違いが起きたときだけ。
 * 中途半端に書き戻すと本文を壊すため、**何も書かずに断る**。
 */
export class ConflictUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictUnsupportedError';
  }
}
