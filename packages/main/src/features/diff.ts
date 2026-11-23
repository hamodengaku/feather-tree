import { canBuildPatch } from '@feathertree/core';
import type { FileDiffDto } from '@feathertree/ipc';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/** git 層の diff のうち、ここで使う分だけの形。 */
interface DiffLike {
  readonly path: string;
  readonly oldPath: FileDiffDto['oldPath'];
  readonly binary: boolean;
  readonly hunks: FileDiffDto['hunks'];
  readonly truncated: boolean;
}

/**
 * diff を DTO へ写す。作業ツリー・コミット・stash のどの diff も同じ形で返す（描画側が 1 つの形だけを相手にできる）。
 *
 * preamble は載せない（git の内部形式を renderer へ漏らさない）。代わりに「hunk 単位で操作できるか」だけを渡す。
 */
export function toFileDiffDto(diff: DiffLike, hunkStageable: boolean): FileDiffDto {
  return {
    path: diff.path,
    oldPath: diff.oldPath,
    binary: diff.binary,
    hunks: diff.hunks,
    truncated: diff.truncated,
    hunkStageable,
  };
}

/** 選んだ 1 ファイルの中身（対応表 #18 / #19 / #52）と、未マージのファイルのマーカー（決定 30）。 */
export function diffHandlers(host: Host): Handlers<'diff'> {
  return {
    get: async ({ session, path, side }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const diff = await target.getDiff(path, side, ctx.signal);
      if (diff === null) return null;
      // combined（HEAD → 作業ツリー）は index を挟まないので、ステージ／アンステージの相手にならない
      return toFileDiffDto(diff, side !== 'combined' && canBuildPatch(diff) === null);
    },

    /*
     * 未マージファイルのマーカー表示。git は動かない（作業ツリーのファイルを読むだけ）。
     * モデルと DTO が同形なので、diff と違って写し替えるものが無い。
     */
    getConflict: ({ session, path }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      host.requireUnmerged(target, path);
      return target.getConflict(path, ctx.signal);
    },

    /*
     * 衝突 1 件の採用。**この操作は作業ツリーのファイルを直接書く**ので、共通の門
     * （パス・実体パス・スナップショットで未マージ）を通してから core へ渡す。
     * 座標が非負の整数であること・採り方が 4 種のどれかであることは、契約のスキーマが見ている。
     */
    resolveConflict: async ({ session, path, section, choice }, ctx) => {
      const target = host.session(session);
      const ops = host.ops(session);
      const gated = await host.conflictTarget(target, path);
      if (section.endLine <= section.startLine) {
        throw new HandlerError({ kind: 'internal', message: 'コンフリクトの指定が不正です。' });
      }
      // 読み直し・照合・バイト列での書き込みは、全形式で共通の骨格（core の session/conflict/）
      return ops.resolveConflict(gated, section, choice, ctx.signal);
    },
  };
}
