/*
 * 未マージの解消の書き戻しの**共通の骨格**（docs/08-refactor-plan.md 4.7）。
 *
 * 形式（テキスト・CSV・ブック・Unity）ごとの差は 3 つだけで、`ConflictWrite` の `identify`（読み直したものから
 * 同一性を作る＝両側を読む）と `compose`（計画して組み立てる。バイト列か、断る理由を投げる）に入る。
 * それ以外はすべてここで、全形式が同じ順に通る:
 *
 *   0. 門（gate.ts）を通った印を受け取る
 *   1. 上書きの確認（overwrite.ts）。**列に並ぶ前に**断る——列の中で断ると、効果表の `writeWorktree` が
 *      失敗の後始末で作業ツリーの世代を進め、確認を経て送り直された要求が「比較が古い」で落ちるため
 *   2. 列に並ぶ（`execute('writeWorktree')`。成功でも失敗でも作業ツリーの世代が進み、比較のキャッシュは作り直される）
 *   3. 作業ツリーを読み直す（worktree.ts）
 *   4. 照合: 読み直したものから作った同一性が、表示を作ったときと同じか（違えば diff-stale）
 *   5. 組み立てる
 *   6. **バイト列のまま**書く（文字列に戻さない。文字コード・改行・BOM は組み立てが元のバイトから継ぎ合わせて保つ）
 *   7. 書いた中身の指紋を「自分の書き出し」として記録する
 *
 * index には触れない（解決済みにするのは利用者のステージ。決定 30）。git は組み立てが段を読む（#49）とき以外 0 プロセス。
 */

import { WorktreeFileLockedError, writeWorktreeBytes, type GitContext } from '@feathertree/git';
import type { DestructiveAction } from '@feathertree/domain';
import type { Revisions } from '../slices.js';
import { contentHashYielding } from '../contentHash.js';
import { ConflictUnsupportedError, StaleDiffError } from '../sessionErrors.js';
import type { ConflictTarget } from './gate.js';
import { overwriteConfirmation, type OverwriteCheck, type OwnWrites } from './overwrite.js';
import { readConflictWorktree, type ConflictReadSource, type ConflictWorktree } from './worktree.js';

/** 書き戻しの結果。値と、後始末まで済んだ時点の世代（`RepositorySession.execute` の結果と同じ形）。 */
export interface ConflictExecuted<T> {
  readonly value: T;
  readonly revs: Revisions;
}

/**
 * 骨格が使うセッションの口。`RepositorySession` がこれを満たす。
 * セッションのクラスを型として参照しないのは、セッション → 形式 → 骨格 → セッションの循環を作らないため
 * （`.dependency-cruiser.cjs` は型だけの参照も循環に数える）。
 */
export interface ConflictWriteHost extends ConflictReadSource {
  context(signal?: AbortSignal): GitContext;
  readonly conflictWrites: OwnWrites;
  /** 効果表の `writeWorktree` で列に並べて実行する（成功でも失敗でも作業ツリーの世代が進む）。 */
  execute<T>(name: 'writeWorktree', run: () => Promise<T>, signal?: AbortSignal): Promise<ConflictExecuted<T>>;
}

/** 読み直したものから作った同一性と、組み立てに渡す中間の結果。 */
export interface Identified<S> {
  readonly key: string;
  readonly state: S;
}

/** 1 回の書き戻し。形式ごとに作る。 */
export interface ConflictWrite<S, T> {
  readonly target: ConflictTarget;
  /** 実行ログの見出し（読み直し・書き込み）。形式ごとに以前のものを保つ。 */
  readonly labels: { readonly read: string; readonly write: string };
  /** 作業ツリーの読み直しの上限。無ければ読み切る。 */
  readonly maxBytes?: number;
  /** 段の方式の上書きの確認の材料。マーカーの方式は null（無確認）。 */
  readonly overwrite: OverwriteCheck | null;
  /** 表示を作ったときの同一性。`identify` が返す key と比べる。 */
  readonly seen: string;
  /** 照合で食い違ったときの文面。省けば StaleDiffError の既定の文面。 */
  readonly staleMessage?: string;
  /**
   * 読み直した作業ツリーから同一性を作る（形式の差その 1: 両側を読む）。
   * 採用できない形（バイナリ・壊れたマーカー）なら ConflictUnsupportedError、無いなら StaleDiffError を投げてよい。
   */
  identify(fresh: ConflictWorktree): Identified<S>;
  /**
   * 計画して組み立てる（形式の差その 2・3）。照合に通った後だけ呼ばれる。
   * 書くバイト列と、呼び出し側へ返す値を返す。採用できなければ投げる（何も書かない）。
   */
  compose(state: S, fresh: ConflictWorktree): Promise<{ readonly bytes: Uint8Array; readonly value: T }>;
}

export interface ConflictWriteOptions {
  readonly signal?: AbortSignal | undefined;
  /** 確認が要るときに呼ぶ。main が `ctx.requireConfirmed` を渡す（確認を経ていなければ投げる）。 */
  readonly confirm?: (action: DestructiveAction) => void;
}

/** 照合だけの同一性（作業ツリーの指紋）。Unity・Excel が使う。使用中で読めなければ別物にする（書けないので古い扱い）。 */
export function fingerprintIdentity(fresh: ConflictWorktree): Identified<ConflictWorktree> {
  return { key: fresh.state === 'locked' ? 'locked' : fresh.fingerprint, state: fresh };
}

export async function writeConflict<S, T>(
  host: ConflictWriteHost,
  spec: ConflictWrite<S, T>,
  options: ConflictWriteOptions = {},
): Promise<ConflictExecuted<T>> {
  const path = spec.target.path;
  const action = overwriteConfirmation(spec.overwrite, host.conflictWrites);
  if (action !== null) {
    if (options.confirm === undefined) throw new ConflictUnsupportedError('作業ツリーを上書きする確認が必要です。');
    options.confirm(action);
  }

  return host.execute(
    'writeWorktree',
    async () => {
      const fresh = await readConflictWorktree(host, path, spec.labels.read, {
        ...(spec.maxBytes === undefined ? {} : { maxBytes: spec.maxBytes }),
        signal: options.signal,
      });
      const identified = spec.identify(fresh);
      if (identified.key !== spec.seen) {
        throw spec.staleMessage === undefined ? new StaleDiffError() : new StaleDiffError(spec.staleMessage);
      }

      const { bytes, value } = await spec.compose(identified.state, fresh);

      const ctx = host.context(options.signal);
      await host.activity([spec.labels.write, path], async () => {
        try {
          await writeWorktreeBytes(ctx, path, bytes);
        } catch (err) {
          if (err instanceof WorktreeFileLockedError) {
            throw new ConflictUnsupportedError('他のアプリがファイルを使用中のため書き込めません。閉じてからやり直してください。');
          }
          throw err;
        }
      });
      host.conflictWrites.record(path, await contentHashYielding(bytes));
      return value;
    },
    options.signal,
  );
}
