import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitContext } from '../commands/context.js';
import { GitCancelledError, WorktreeFileLockedError } from './errors.js';

/**
 * 作業ツリーの直接読み書き（**git は 0 プロセス**。docs/08-refactor-plan.md 4.8）。
 *
 * 未追跡ファイルの diff・コンフリクトのマーカー表示と採用・Unity / Excel の新側の読み書きは、
 * git を起動せずにファイルを直接読む。以前はそれぞれが `readFile` / `writeFile` の呼び方・中止の扱い・
 * エラーコードの読み替えを別々に持っていたので、ここに寄せる。
 *
 * **ここには timeoutMs が無い。** git を起動しないので spawnGit のタイマーが存在しない。
 * 代わりに readFile / writeFile へ AbortSignal を渡し、切断されたネットワークドライブ上の
 * ファイルで固まっても利用者のキャンセルで抜けられるようにしている。中断時の例外は
 * git 層の他の API と揃えて GitCancelledError に寄せる。
 *
 * 「無い」「フォルダだった」を null にするか失敗にするかは呼び出し側で違う
 * （未追跡のフォルダは「差分なし」、Unity の新側ではフォルダは失敗のまま、など）。
 * なのでここでは結果の種類として返し、決めるのは呼び出し側に任せる。
 */

/** 読みの結果。`missing` / `not-a-file` は元のエラーを持つ（呼び出し側がそのまま投げられるように）。 */
export type WorktreeRead =
  | { readonly kind: 'ok'; readonly bytes: Buffer }
  /** 上限を超えた。中身は持たずに大きさだけを返す。 */
  | { readonly kind: 'too-large'; readonly bytes: number }
  /** 無い（ENOENT / 途中のフォルダがファイルだった ENOTDIR）。 */
  | { readonly kind: 'missing'; readonly cause: unknown }
  /** ファイルではない（フォルダなど。EISDIR、または stat で通常のファイルでない）。 */
  | { readonly kind: 'not-a-file'; readonly cause: unknown };

export interface WorktreeReadOptions {
  /**
   * これを超えたら読まない。渡したときだけ**先に stat で大きさを見る**（100MB のブックを読んでから
   * 捨てない）。渡さなければ stat を打たずに読む（以前の呼び方と同じ 1 回の I/O に保つ）。
   */
  readonly maxBytes?: number;
  /**
   * 他のアプリが読み取りも許さない形で開いている（EBUSY / EPERM / EACCES）ときに
   * `WorktreeFileLockedError` にする。偽なら元のエラーのまま投げる（画面に「使用中」を出さない読み）。
   */
  readonly lockedError?: boolean;
}

export interface WorktreeWriteOptions {
  /** 読みと同じ。Excel が開いていて書かせてくれないときに `WorktreeFileLockedError` にする。 */
  readonly lockedError?: boolean;
}

/** 読むのに要る文脈。作業スレッド（決定 36）は git を起動しないので、git のパスなどを持たない。 */
export type WorktreeReadContext = Pick<GitContext, 'cwd' | 'signal'>;

/** 作業ツリーのファイルを読む。中止は GitCancelledError。 */
export async function readWorktreeFile(
  ctx: WorktreeReadContext,
  path: string,
  options: WorktreeReadOptions = {},
): Promise<WorktreeRead> {
  const absolute = join(ctx.cwd, path);
  try {
    if (options.maxBytes !== undefined) {
      const info = await stat(absolute);
      if (!info.isFile()) return { kind: 'not-a-file', cause: null };
      if (info.size > options.maxBytes) return { kind: 'too-large', bytes: info.size };
    }
    const bytes = await readFile(absolute, ctx.signal === undefined ? {} : { signal: ctx.signal });
    // stat の後に書き足されていることがある
    if (options.maxBytes !== undefined && bytes.length > options.maxBytes) {
      return { kind: 'too-large', bytes: bytes.length };
    }
    return { kind: 'ok', bytes };
  } catch (err) {
    if (ctx.signal?.aborted === true) throw new GitCancelledError();
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing', cause: err };
    if (code === 'EISDIR') return { kind: 'not-a-file', cause: err };
    if (options.lockedError === true && isLocked(code)) throw new WorktreeFileLockedError(path, err);
    throw err;
  }
}

/**
 * 作業ツリーのファイルへ書く。**インデックスには触れない**（解決済みにするのは利用者のステージ）。
 * 文字列は UTF-8 で書く。中止は GitCancelledError。
 */
export async function writeWorktreeFile(
  ctx: GitContext,
  path: string,
  data: string | Uint8Array,
  options: WorktreeWriteOptions = {},
): Promise<void> {
  const encoding = typeof data === 'string' ? { encoding: 'utf8' as const } : {};
  try {
    await writeFile(join(ctx.cwd, path), data, ctx.signal === undefined ? encoding : { ...encoding, signal: ctx.signal });
  } catch (err) {
    if (ctx.signal?.aborted === true) throw new GitCancelledError();
    if (options.lockedError === true && isLocked(errorCode(err))) throw new WorktreeFileLockedError(path, err);
    throw err;
  }
}

function errorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

function isLocked(code: unknown): boolean {
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}
