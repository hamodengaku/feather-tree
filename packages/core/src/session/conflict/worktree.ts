/*
 * 未マージのファイルの作業ツリーを読む（**git は 0 プロセス**）。表示を作るとき（Unity のビュー・Excel の比較）と、
 * 書く直前の読み直し（writer.ts）の両方がここを通るので、指紋の作り方が 1 つになる。
 *
 * 指紋は**バイト列**の sha1（以前の Unity は UTF-8 の文字列に直してから数えていたので、UTF-8 として読めない
 * バイトやバイナリの違いを見落としえた）。無ければ `absent`、大きすぎる・他のアプリが掴んでいて読めなければ
 * `unknown`（確かめられない。上書きの確認では「手で編集したかもしれない」側に倒す）。
 */

import { WorktreeFileLockedError, readWorktreeFile, type WorktreeReadContext } from '@feathertree/git';
import { contentHashYielding } from '../contentHash.js';

export interface ConflictWorktree {
  readonly state: 'ok' | 'absent' | 'too-large' | 'locked';
  /** `ok` のときだけ。 */
  readonly bytes: Buffer | null;
  /** 大きすぎるときの大きさ。それ以外は読んだバイト数（無ければ 0）。 */
  readonly size: number;
  readonly fingerprint: string;
  /** 読めなかったときの文面（使用中など）。 */
  readonly detail: string | null;
}

export interface ConflictReadSource {
  context(signal?: AbortSignal): WorktreeReadContext;
  /** git ではない作業（作業ツリーの直接読み書き）を実行ログに載せる包み。 */
  activity<T>(args: readonly string[], run: () => Promise<T>): Promise<T>;
}

/** 指紋の特別な値。 */
export const FINGERPRINT_ABSENT = 'absent';
export const FINGERPRINT_UNKNOWN = 'unknown';

/**
 * 作業ツリーを読む。`label` は実行ログの見出し（形式ごとに以前のものを保つ）。
 * `maxBytes` を渡せば、超えたものは読まずに `too-large`。フォルダなど通常のファイルでないものは `absent`。
 */
export async function readConflictWorktree(
  source: ConflictReadSource,
  path: string,
  label: string,
  options: { readonly maxBytes?: number; readonly signal?: AbortSignal | undefined } = {},
): Promise<ConflictWorktree> {
  const ctx = source.context(options.signal);
  return source.activity([label, path], async () => {
    try {
      const read = await readWorktreeFile(ctx, path, {
        lockedError: true,
        ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      });
      if (read.kind === 'missing' || read.kind === 'not-a-file') {
        return { state: 'absent', bytes: null, size: 0, fingerprint: FINGERPRINT_ABSENT, detail: null };
      }
      if (read.kind === 'too-large') {
        return { state: 'too-large', bytes: null, size: read.bytes, fingerprint: FINGERPRINT_UNKNOWN, detail: null };
      }
      return { state: 'ok', bytes: read.bytes, size: read.bytes.length, fingerprint: await contentHashYielding(read.bytes), detail: null };
    } catch (err) {
      if (err instanceof WorktreeFileLockedError) {
        return { state: 'locked', bytes: null, size: 0, fingerprint: FINGERPRINT_UNKNOWN, detail: err.message };
      }
      throw err;
    }
  });
}
