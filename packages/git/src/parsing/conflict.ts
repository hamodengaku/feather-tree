import type {
  ConflictBlock,
  ConflictChoice,
  ConflictFile,
  ConflictLine,
  ConflictSection,
} from '../model/types.js';

/**
 * コンフリクトマーカーの走査と、1 ブロック分の採用（対応表の対象外 — git を起動しない）。
 *
 * **マーカーの走査はここが唯一の実装**（docs/08-refactor-plan.md 4.7）。テキストの表示と採用・CSV の両側の
 * 組み立て（excel 層）・Unity の「マーカーが残っているか」（core）は、どれもこの走査の結果を使う。
 * 以前は git 層（文字列の正規表現）・Unity（`^<{7}(?!<)`）・CSV（バイト単位）の 3 通りがあり、読み方が
 * 少しずつ違った。
 *
 * **バイト列のまま走査する。** 記号（`<` `|` `=` `>` 空白）と改行（CR LF）はどれも ASCII で、UTF-8 の多バイト
 * 文字にも Shift_JIS の 2 バイト目（0x40 以上）にも現れないので、文字コードを知らずに行と記号を読める。
 * 採用の結果も元のバイト範囲を継ぎ合わせて作るので、文字コード・改行・BOM はそのまま残る
 * （以前は UTF-8 の文字列に直して書き戻していたため、Shift_JIS のファイルを壊しえた）。
 * UTF-16 は記号が 2 バイトになるので 1 件も見つからない（「マーカーが無い」に倒れる）。
 *
 * マーカーの長さは **7 文字固定**とする。git の `conflict-marker-size`（gitattributes）で
 * 長さを変えているリポジトリでは 1 件も見つからず、画面は「マーカーが見つからない」に倒れる
 * （＝外部ツールで解決してもらう）。誤って 8 文字以上の `<<<<<<<<` を含む本文を
 * マーカーと読み違えるより、見つけられないほうが安全なのでこちらを採る。
 * 7 文字の後ろは「行末」か「空白 + ラベル」だけを認める（`=======` はラベルを持たない）。
 */

const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const OURS = 0x3c; /* < */
const BASE = 0x7c; /* | */
const SEPARATOR = 0x3d; /* = */
const THEIRS = 0x3e; /* > */

/**
 * 走査の結果。行の位置はバイトの添字で持つ（行ごとの文字列は作らない。100MB のシーンでも
 * 行の頭の表 1 本で済む）。
 */
export interface ConflictScan {
  readonly bytes: Uint8Array;
  /**
   * 行の頭のバイト位置（0 始まりの行番号で引く）。最後に「終端」として `bytes.length` を 1 つ足してある
   * （行 k は `[lineStarts[k], lineStarts[k + 1])`。終端記号を含む）。
   */
  readonly lineStarts: Uint32Array;
  readonly lineCount: number;
  readonly blocks: readonly ConflictBlock[];
  /**
   * マーカーが壊れている（閉じていない・入れ子）。
   *
   * 採用ボタンを出さない印。中途半端に解決すると本文を壊すので、
   * このファイルは丸ごと外部ツールに委ねる。
   */
  readonly malformed: boolean;
}

export interface ConflictViewOptions {
  /** 衝突の前後に付ける文脈行の数。既定は 3（diff の既定と同じ）。 */
  readonly contextLines?: number;
  /** 画面に出す行数の上限。超えた分は切り、truncated を立てる。 */
  readonly maxLines?: number;
}

const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_LINES = 20000;

const decoder = new TextDecoder('utf-8');

/** 行の頭の表を作る。LF だけを行の区切りにする（CR LF の CR は本文の終わりの印として後で落とす）。 */
function lineStartsOf(bytes: Uint8Array): Uint32Array {
  let starts = new Uint32Array(1024);
  let count = 0;
  const push = (at: number): void => {
    if (count === starts.length) {
      const grown = new Uint32Array(starts.length * 2);
      grown.set(starts);
      starts = grown;
    }
    starts[count] = at;
    count += 1;
  };
  let at = 0;
  while (at < bytes.length) {
    push(at);
    const nl = bytes.indexOf(LF, at);
    if (nl < 0) break;
    at = nl + 1;
  }
  // 終端（最後の行の終わり）
  push(bytes.length);
  return starts.subarray(0, count);
}

/** 行 k の本文の終わり（CR LF / LF を含まない）。 */
export function lineBodyEnd(scan: Pick<ConflictScan, 'bytes' | 'lineStarts'>, k: number): number {
  const start = scan.lineStarts[k] ?? 0;
  let end = scan.lineStarts[k + 1] ?? start;
  // CR は LF の直前にあるときだけ終端記号の一部（以前の文字列版の splitLines と同じ）
  if (end > start && scan.bytes[end - 1] === LF) {
    end -= 1;
    if (end > start && scan.bytes[end - 1] === CR) end -= 1;
  }
  return end;
}

/** 行 k の本文（表示用。UTF-8 として読む）。 */
export function lineText(scan: ConflictScan, k: number): string {
  return decoder.decode(scan.bytes.subarray(scan.lineStarts[k] ?? 0, lineBodyEnd(scan, k)));
}

/**
 * 行 k が記号 `symbol` のマーカーか。マーカーならラベル（空白の後ろ。無ければ空文字）を、違えば null を返す。
 * `labelled` が偽（`=======`）なら、7 文字ちょうどの行だけを認める。
 */
function markerLabel(scan: ConflictScan, k: number, symbol: number, labelled: boolean): string | null {
  const start = scan.lineStarts[k] ?? 0;
  const end = lineBodyEnd(scan, k);
  if (end - start < 7) return null;
  for (let i = 0; i < 7; i += 1) if (scan.bytes[start + i] !== symbol) return null;
  if (end - start === 7) return '';
  if (!labelled || scan.bytes[start + 7] !== SPACE) return null;
  return decoder.decode(scan.bytes.subarray(start + 8, end));
}

/**
 * コンフリクトマーカーを探す。
 *
 * 走査は **`<<<<<<<` を見つけたときだけ**状態機械に入る。ブロックの外にある
 * `=======` や `>>>>>>>` は本文として扱う（Markdown の見出し下線が `=======` になるため、
 * これを壊れた印にすると普通のファイルが解決不能になる）。
 * ブロックの中で次の `<<<<<<<` に出会う／閉じないまま終端に着いたら malformed。
 *
 * malformed でも、そこまでに読めたブロックは返す。画面に「何も無い」と出すより、読めたところまで見せて
 * **採用ボタンだけを消す**ほうが、外部ツールへ持っていく判断の材料になる（採否の判断は呼び出し側が行う）。
 */
export function scanConflictMarkers(bytes: Uint8Array): ConflictScan {
  const lineStarts = lineStartsOf(bytes);
  const lineCount = lineStarts.length - 1;
  const partial: ConflictScan = { bytes, lineStarts, lineCount, blocks: [], malformed: false };
  const blocks: ConflictBlock[] = [];
  let malformed = false;

  // 行頭が `<` でない行は読む必要が無い。多くの行をここで飛ばす（100MB のシーンを 1 行ずつ解かない）
  const startsWith = (k: number, symbol: number): boolean => bytes[lineStarts[k] ?? 0] === symbol;

  let i = 0;
  while (i < lineCount) {
    const ourLabel = startsWith(i, OURS) ? markerLabel(partial, i, OURS, true) : null;
    if (ourLabel === null) {
      i += 1;
      continue;
    }

    let baseLine: number | null = null;
    let baseLabel: string | null = null;
    let separatorLine: number | null = null;
    let endLine: number | null = null;
    let theirLabel = '';

    let j = i + 1;
    for (; j < lineCount; j += 1) {
      const lead = bytes[lineStarts[j] ?? 0];
      if (lead !== OURS && lead !== BASE && lead !== SEPARATOR && lead !== THEIRS) continue;

      if (lead === OURS && markerLabel(partial, j, OURS, true) !== null) {
        // 入れ子。どちらの側の本文か決められないので、このファイルは触らない
        malformed = true;
        break;
      }

      if (separatorLine === null && baseLine === null && lead === BASE) {
        const base = markerLabel(partial, j, BASE, true);
        if (base !== null) {
          baseLine = j + 1;
          baseLabel = base;
          continue;
        }
      }

      if (separatorLine === null) {
        if (lead === SEPARATOR && markerLabel(partial, j, SEPARATOR, false) !== null) separatorLine = j + 1;
        continue;
      }

      if (lead === THEIRS) {
        const end = markerLabel(partial, j, THEIRS, true);
        if (end !== null) {
          endLine = j + 1;
          theirLabel = end;
          break;
        }
      }
    }

    if (malformed) break;

    if (separatorLine === null || endLine === null) {
      // 閉じていないマーカー。ここから先は構造が読めない
      malformed = true;
      break;
    }

    const startLine = i + 1;
    const ourEnd = baseLine ?? separatorLine;
    blocks.push({
      index: blocks.length,
      startLine,
      baseLine,
      separatorLine,
      endLine,
      ourLabel,
      baseLabel,
      theirLabel,
      ourCount: ourEnd - startLine - 1,
      baseCount: baseLine === null ? 0 : separatorLine - baseLine - 1,
      theirCount: endLine - separatorLine - 1,
    });

    i = endLine;
  }

  return { bytes, lineStarts, lineCount, blocks, malformed };
}

/** マーカーが 1 つでも始まっているか（読めたブロックがある、または壊れたマーカーがある）。 */
export function hasConflictMarkers(scan: ConflictScan): boolean {
  return scan.blocks.length > 0 || scan.malformed;
}

/** ブロックの各側が占める範囲（0 始まりの行番号・終端は含まない）。 */
export function blockRanges(block: ConflictBlock): {
  readonly ours: readonly [number, number];
  readonly base: readonly [number, number] | null;
  readonly theirs: readonly [number, number];
} {
  const ourEnd = (block.baseLine ?? block.separatorLine) - 1;
  return {
    ours: [block.startLine, ourEnd],
    base: block.baseLine === null ? null : [block.baseLine, block.separatorLine - 1],
    theirs: [block.separatorLine, block.endLine - 1],
  };
}

/** 行 [from, to)（0 始まり）のバイト列（終端記号を含む）。 */
function linesBytes(scan: ConflictScan, from: number, to: number): Uint8Array {
  return scan.bytes.subarray(scan.lineStarts[from] ?? 0, scan.lineStarts[to] ?? scan.bytes.length);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * 1 ブロックだけを採用して、ファイル全体のバイト列を作り直す。
 *
 * マーカー行（`<<<<<<<` / `|||||||` / `=======` / `>>>>>>>`）と、採用しなかった側、
 * および共通祖先（diff3 スタイル）は落ちる。**他のブロックと、採用した側の本文には 1 バイトも触れない**
 * （元のバイト範囲をそのまま継ぎ合わせる。文字コード・改行・BOM を保つ）。
 */
export function resolveConflictBlock(scan: ConflictScan, block: ConflictBlock, choice: ConflictChoice): Uint8Array {
  const ranges = blockRanges(block);
  const ours = linesBytes(scan, ranges.ours[0], ranges.ours[1]);
  const theirs = linesBytes(scan, ranges.theirs[0], ranges.theirs[1]);
  const picked =
    choice === 'ours'
      ? [ours]
      : choice === 'theirs'
        ? [theirs]
        : choice === 'ours-theirs'
          ? [ours, theirs]
          : [theirs, ours];

  const before = linesBytes(scan, 0, block.startLine - 1);
  const after = linesBytes(scan, block.endLine, scan.lineCount);
  let out = concat([before, ...picked, after]);

  /*
   * 元のファイルが改行で終わっていなければ、その性質を保つ。
   *
   * 末尾に改行が無いのは `>>>>>>>` の行（＝これから消す行）なので、素直につなぐと
   * **採用した最後の行の改行が残り、ファイルに改行が 1 つ増える**。git の diff に
   * 「\ No newline at end of file」の出入りとして現れてしまうので、ここで落とす。
   */
  const lastIndex = block.endLine - 1;
  const endsWithoutNewline =
    block.endLine === scan.lineCount && lineBodyEnd(scan, lastIndex) === (scan.lineStarts[lastIndex + 1] ?? 0);
  if (endsWithoutNewline && out.length > 0 && out[out.length - 1] === LF) {
    const cut = out.length >= 2 && out[out.length - 2] === CR ? 2 : 1;
    out = out.subarray(0, out.length - cut);
  }
  return out;
}

/**
 * 画面に出す形へ組み替える。
 *
 * ファイル全体は出さない。**衝突のまわりだけ**を diff の hunk と同じ見え方で並べる
 * （利用者が読みたいのはマーカーの中身であり、無関係な数千行ではない）。
 * 文脈行が隣のブロックと重ならないよう、前のブロックが使い切った位置から切り出す。
 * 本文は UTF-8 として読む（表示だけ。書き戻しはバイト列のまま）。
 */
export function buildConflictFile(
  path: string,
  scan: ConflictScan,
  options: ConflictViewOptions = {},
): ConflictFile {
  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_CONTEXT_LINES);
  const maxLines = Math.max(1, options.maxLines ?? DEFAULT_MAX_LINES);

  const sections: ConflictSection[] = [];
  let budget = maxLines;
  let fileTruncated = false;
  /** ここまでの行は既にどこかの節で出した（0 始まり）。 */
  let consumed = 0;

  scan.blocks.forEach((block, position) => {
    const ranges = blockRanges(block);
    const startIndex = block.startLine - 1;
    const endIndex = block.endLine - 1;
    const nextStart = scan.blocks[position + 1]?.startLine;

    const beforeFrom = Math.max(consumed, startIndex - contextLines);
    const afterTo = Math.min(
      nextStart === undefined ? scan.lineCount : nextStart - 1,
      endIndex + 1 + contextLines,
    );

    const lines: ConflictLine[] = [];
    let sectionTruncated = false;

    const push = (index: number, kind: ConflictLine['kind']): void => {
      if (budget <= 0) {
        sectionTruncated = true;
        fileTruncated = true;
        return;
      }
      lines.push({ kind, text: lineText(scan, index), lineNo: index + 1 });
      budget -= 1;
    };

    for (let k = beforeFrom; k < startIndex; k += 1) push(k, 'context');
    push(startIndex, 'marker');
    for (let k = ranges.ours[0]; k < ranges.ours[1]; k += 1) push(k, 'ours');
    if (block.baseLine !== null && ranges.base !== null) {
      push(block.baseLine - 1, 'marker');
      for (let k = ranges.base[0]; k < ranges.base[1]; k += 1) push(k, 'base');
    }
    push(block.separatorLine - 1, 'marker');
    for (let k = ranges.theirs[0]; k < ranges.theirs[1]; k += 1) push(k, 'theirs');
    push(endIndex, 'marker');
    for (let k = endIndex + 1; k < afterTo; k += 1) push(k, 'context');

    consumed = afterTo;
    sections.push({
      index: block.index,
      startLine: block.startLine,
      endLine: block.endLine,
      ourLabel: block.ourLabel,
      theirLabel: block.theirLabel,
      baseLabel: block.baseLabel,
      ourCount: block.ourCount,
      theirCount: block.theirCount,
      lines,
      truncated: sectionTruncated,
    });
  });

  return {
    path,
    binary: false,
    malformed: scan.malformed,
    sections,
    truncated: fileTruncated,
  };
}
