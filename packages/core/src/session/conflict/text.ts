/*
 * テキストのコンフリクトの採用（決定 30）を共通の骨格（writer.ts）に載せる。**git は 0 プロセス。**
 *
 *   - 両側を読む … 作業ツリーのマーカーを走査する（git 層の `scanConflictMarkers`。走査の実装はそこ 1 か所）
 *   - 計画する   … renderer が指したブロックと採り方（4 種）
 *   - 組み立てる … 元の行のバイト範囲を継ぎ合わせる（`resolveConflictBlock`）。文字コード・改行・BOM を保つ
 *
 * 照合の同一性は「表示していたブロックの位置と各側の行数」。テキストの表示はキャッシュせず（毎回読む）、DTO にも
 * トークンの欄が無いので、renderer が送ってくる座標がそのまま「画面が見ている比較」の印になる。
 * マーカーの方式なので上書きの確認は無い（決定 30）。選択の持ち越しも無い（1 回の採用が 1 ブロック）。
 */

import { looksBinary, resolveConflictBlock, scanConflictMarkers, type ConflictBlock, type ConflictChoice, type ConflictScan } from '@feathertree/git';
import { ConflictUnsupportedError, StaleDiffError } from '../sessionErrors.js';
import type { ConflictTarget } from './gate.js';
import type { ConflictWrite } from './writer.js';

/** renderer から届く「どの衝突か」。行番号と各側の行数は、表示していたものと同じかの指紋。 */
export interface ConflictSelection {
  readonly index: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly ourCount: number;
  readonly theirCount: number;
}

function selectionKey(s: ConflictSelection): string {
  return [s.index, s.startLine, s.endLine, s.ourCount, s.theirCount].join(':');
}

/** 書き戻しの結果。このファイルに残っている衝突の数。 */
export interface TextResolution {
  readonly remaining: number;
}

export function textConflictWrite(
  target: ConflictTarget,
  selection: ConflictSelection,
  choice: ConflictChoice,
): ConflictWrite<{ readonly scan: ConflictScan; readonly block: ConflictBlock }, TextResolution> {
  return {
    target,
    labels: { read: 'read-conflict', write: 'write-conflict' },
    overwrite: null,
    seen: selectionKey(selection),
    staleMessage: '表示中のコンフリクトがファイルの現在の内容と食い違っています。差分を取り直してからやり直してください。',
    identify(fresh) {
      if (fresh.state === 'absent') {
        throw new StaleDiffError('対象のファイルが作業ツリーにありません。一覧を更新してください。');
      }
      if (fresh.state === 'locked' || fresh.bytes === null) {
        throw new ConflictUnsupportedError('他のアプリがファイルを使用中のため読めません。閉じてからやり直してください。');
      }
      if (looksBinary(fresh.bytes)) throw new ConflictUnsupportedError('バイナリファイルは採用できません。');
      const scan = scanConflictMarkers(fresh.bytes);
      if (scan.malformed) {
        throw new ConflictUnsupportedError('コンフリクトマーカーの対応が取れていません。外部ツールで解決してください。');
      }
      const block = scan.blocks[selection.index];
      // 行番号と各側の行数が一致しなければ、表示してから誰かがファイルを書き換えている
      return { key: block === undefined ? 'none' : selectionKey(block), state: { scan, block: block as ConflictBlock } };
    },
    compose({ scan, block }) {
      // 消したのは 1 ブロックだけで、他のブロックの中身は動かない
      return Promise.resolve({ bytes: resolveConflictBlock(scan, block, choice), value: { remaining: scan.blocks.length - 1 } });
    },
  };
}
