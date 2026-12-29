/*
 * Excel のコンフリクトの採用（決定 34）の書き戻しを、未マージの解消の共通の骨格（conflict/writer.ts）に載せる。
 *
 * 計画と組み立ては作業スレッドの中（excelConflict.ts）。ここは段を #49 で読み直して渡し、できたバイト列を骨格に返す。
 */

import { ConflictUnsupportedError, StaleDiffError } from './sessionErrors.js';
import type { ConflictTarget } from './conflict/gate.js';
import { fingerprintIdentity, type ConflictWrite } from './conflict/writer.js';
import type { ConflictWorktree } from './conflict/worktree.js';
import type { ExcelResolveRequest } from './excelConflict.js';
import type { ComposeRefusal } from './excelDocument.js';
import { EXCEL_MAX_BYTES, excelOverwriteCheck, type ExcelHandle, type ExcelViewSource } from './excelViews.js';

export function excelConflictWrite(
  source: ExcelViewSource,
  target: ConflictTarget,
  view: ExcelHandle,
  request: ExcelResolveRequest,
  signal?: AbortSignal,
): ConflictWrite<ConflictWorktree, void> {
  const conflict = view.head.conflict;
  if (conflict === null) throw new ConflictUnsupportedError('このファイルは未マージではありません。');
  return {
    target,
    labels: { read: 'read-worktree', write: 'write-worktree' },
    maxBytes: EXCEL_MAX_BYTES,
    overwrite: excelOverwriteCheck(view),
    // 比較を作ってから誰か（Excel・エディタ）が書き換えていれば止める
    seen: conflict.fingerprint,
    staleMessage: '表示中の内容が作業ツリーのファイルと食い違っています。取り直してからやり直してください。',
    identify: fingerprintIdentity,
    async compose(fresh) {
      const prepared = await view.prepareCompose(request, conflict.source === 'markers' ? fresh.bytes : null);
      if (!prepared.ok) throw refusalError(prepared);
      const ctx = source.context(signal);
      for (const side of prepared.stages) {
        const read = await view.sendStage(ctx, side);
        if (read.kind === 'absent') throw new StaleDiffError();
        if (read.kind === 'too-large') throw new ConflictUnsupportedError('大きすぎるため採用できません（上限 100MB）。');
      }
      const composed = await view.compose();
      if (!composed.ok) throw refusalError(composed);
      return { bytes: composed.bytes, value: undefined };
    },
  };
}

/** 作業スレッドは例外の種類を渡せないので、断った理由から元のエラーに戻す。 */
function refusalError(refusal: ComposeRefusal): Error {
  return refusal.reason === 'stale' ? new StaleDiffError(refusal.message) : new ConflictUnsupportedError(refusal.message);
}
