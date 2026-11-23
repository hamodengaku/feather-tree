import { describe, expect, it } from 'vitest';
import {
  composeCsv,
  csvRecordSpans,
  csvRecords,
  encodeCsvField,
  splitCsvConflict,
  type CsvMarkerScan,
  type CsvRowPlan,
} from '../src/index.js';

/*
 * CSV のコンフリクト（決定 34）。マーカーの分解と、行・欄の継ぎ合わせ。
 * バイト列のまま扱うので、Shift_JIS の 2 バイト文字も壊さないことを確かめる。
 *
 * マーカーの走査は git 層の 1 か所（`scanConflictMarkers`）にしかなく、excel 層はその結果を受け取るだけ
 * （このパッケージは git を参照できない）。ここではブロックの行番号を手で与えて、分解だけを確かめる。
 * マーカーの読み方（7 文字固定・入れ子・閉じていない）は git 層のテストが見る。
 */

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** 行の頭の表（LF で区切るだけ）と、手で与えたブロック（1 始まりの行番号 [開始, 祖先, 区切り, 終わり]）。 */
function scanOf(bytes: Uint8Array, blocks: readonly (readonly [number, number | null, number, number])[], malformed = false): CsvMarkerScan {
  const starts: number[] = [];
  let at = 0;
  while (at < bytes.length) {
    starts.push(at);
    const nl = bytes.indexOf(0x0a, at);
    if (nl < 0) break;
    at = nl + 1;
  }
  starts.push(bytes.length);
  return {
    lineStarts: starts,
    lineCount: starts.length - 1,
    blocks: blocks.map(([startLine, baseLine, separatorLine, endLine]) => ({ startLine, baseLine, separatorLine, endLine })),
    malformed,
  };
}

function split(
  text: string,
  blocks: readonly (readonly [number, number | null, number, number])[],
): { ours: string; theirs: string; blocks: number } {
  const bytes = encode(text);
  const r = splitCsvConflict(bytes, scanOf(bytes, blocks));
  if (r.kind !== 'split') throw new Error('not split: ' + r.kind);
  return { ours: decode(r.ours), theirs: decode(r.theirs), blocks: r.blocks };
}

describe('splitCsvConflict', () => {
  it('マーカーの外は両側に、中は各側に入る', () => {
    const r = split('h,v\na,1\n<<<<<<< HEAD\nb,M\n=======\nb,T\nc,T\n>>>>>>> topic\nd,4\n', [[3, null, 5, 8]]);
    expect(r.blocks).toBe(1);
    expect(r.ours).toBe('h,v\na,1\nb,M\nd,4\n');
    expect(r.theirs).toBe('h,v\na,1\nb,T\nc,T\nd,4\n');
  });

  it('diff3 の共通祖先はどちらにも入れない・CRLF を保つ', () => {
    const r = split('<<<<<<< HEAD\r\nx,M\r\n||||||| base\r\nx,B\r\n=======\r\nx,T\r\n>>>>>>> topic\r\n', [[1, 3, 5, 7]]);
    expect(r.ours).toBe('x,M\r\n');
    expect(r.theirs).toBe('x,T\r\n');
  });

  it('>>>>>>> で改行なしに終わるファイルは、組んだ結果も改行なしで終わる', () => {
    const r = split('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> t', [[2, null, 4, 6]]);
    expect(r.ours).toBe('a\nb');
    expect(r.theirs).toBe('a\nc');
    const crlf = split('a\r\n<<<<<<< HEAD\r\nb\r\n=======\r\nc\r\n>>>>>>> t', [[2, null, 4, 6]]);
    expect(crlf.ours).toBe('a\r\nb');
  });

  it('複数のブロックと Shift_JIS の本文を、元のバイトのまま両側へ分ける', () => {
    // 「表」（0x95 0x5C）・「ポ」（0x83 0x7C）は 2 バイト目が ASCII の記号と同じ値
    const bytes = Uint8Array.of(
      ...encode('h\n<<<<<<< HEAD\n'), 0x95, 0x5c, ...encode('\n=======\n'), 0x83, 0x7c,
      ...encode('\n>>>>>>> t\nm\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> t\n'),
    );
    const r = splitCsvConflict(bytes, scanOf(bytes, [[2, null, 4, 6], [8, null, 10, 12]]));
    if (r.kind !== 'split') throw new Error('not split');
    expect(r.blocks).toBe(2);
    expect(Array.from(r.ours)).toEqual(Array.from(Uint8Array.of(...encode('h\n'), 0x95, 0x5c, ...encode('\nm\nx\n'))));
    expect(Array.from(r.theirs)).toEqual(Array.from(Uint8Array.of(...encode('h\n'), 0x83, 0x7c, ...encode('\nm\ny\n'))));
  });

  it('マーカーが無い・壊れている・UTF-16 を見分ける', () => {
    const plain = encode('a,1\n');
    expect(splitCsvConflict(plain, scanOf(plain, [])).kind).toBe('none');
    const broken = encode('<<<<<<< HEAD\na\n');
    expect(splitCsvConflict(broken, scanOf(broken, [], true)).kind).toBe('malformed');
    const utf16 = Uint8Array.of(0xff, 0xfe, 0x61, 0x00);
    expect(splitCsvConflict(utf16, scanOf(utf16, [])).kind).toBe('unsupported');
  });
});

describe('csvRecordSpans', () => {
  it('レコードの区切りが csvRecords と一致する（引用符の中の改行・カンマ・""）', () => {
    const text = 'a,"b,c",d\r\n"x\ny","q""q"\n\nlast,"open';
    const bytes = encode(text);
    const spans = csvRecordSpans(bytes);
    const records = [...csvRecords(text)];
    expect(spans.records.length).toBe(records.length);
    spans.records.forEach((r, i) => expect(r.fields.length).toBe(records[i]?.length));
    expect(decode(bytes.subarray(...(spans.records[0]?.fields[1] ?? [0, 0])))).toBe('"b,c"');
  });

  it('UTF-8 の BOM を飛ばす', () => {
    const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, ...encode('a,b\n'));
    const spans = csvRecordSpans(bytes);
    expect(spans.bom).toBe(3);
    expect(spans.records[0]?.fields[0]).toEqual([3, 4]);
  });
});

describe('composeCsv', () => {
  const ours = encode('h,v\nb,M,1\n"q,1",x\n');
  const theirs = encode('h,v\nb,T,2\nnew,row\n"q,1",y\n');

  it('丸ごと片側の行は元のバイトのまま、混ざる行は欄を継ぎ合わせる', () => {
    const plans: CsvRowPlan[] = [
      { kind: 'ours', row: 0 },
      { kind: 'mixed', oursRow: 1, theirsRow: 1, theirsCols: new Set([2]) },
      { kind: 'theirs', row: 2 },
      { kind: 'mixed', oursRow: 2, theirsRow: 3, theirsCols: new Set([1]) },
    ];
    expect(decode(composeCsv(ours, theirs, plans))).toBe('h,v\nb,M,2\nnew,row\n"q,1",y\n');
  });

  it('欄の数が違えば多いほうに合わせる（足りない側の欄は空）', () => {
    const plans: CsvRowPlan[] = [{ kind: 'mixed', oursRow: 0, theirsRow: 1, theirsCols: new Set([2]) }];
    expect(decode(composeCsv(ours, theirs, plans))).toBe('h,v,2\n');
  });

  it('末尾の改行の有無は自分側に合わせ、途中に来た改行なしのレコードには改行を補う', () => {
    const o = encode('a\r\nb');
    const t = encode('c');
    const plans: CsvRowPlan[] = [
      { kind: 'theirs', row: 0 },
      { kind: 'ours', row: 0 },
      { kind: 'ours', row: 1 },
    ];
    expect(decode(composeCsv(o, t, plans))).toBe('c\r\na\r\nb');
  });

  it('Shift_JIS の 2 バイト文字を壊さない（2 バイト目が 0x5c・0x7c でも）', () => {
    // 「表」= 0x95 0x5c、「怖」= 0x95 0x7c
    const o = Uint8Array.of(0x95, 0x5c, 0x2c, 0x31, 0x0a);
    const t = Uint8Array.of(0x95, 0x7c, 0x2c, 0x32, 0x0a);
    const out = composeCsv(o, t, [{ kind: 'mixed', oursRow: 0, theirsRow: 0, theirsCols: new Set([1]) }]);
    expect(Array.from(out)).toEqual([0x95, 0x5c, 0x2c, 0x32, 0x0a]);
  });

  it('BOM は自分側のものを先頭に付ける', () => {
    const o = Uint8Array.of(0xef, 0xbb, 0xbf, ...encode('a\n'));
    const t = Uint8Array.of(0xef, 0xbb, 0xbf, ...encode('b\n'));
    expect(Array.from(composeCsv(o, t, [{ kind: 'theirs', row: 0 }]))).toEqual([0xef, 0xbb, 0xbf, 0x62, 0x0a]);
  });
});

describe('打った値の欄（docs/07 7.1）', () => {
  it('カンマ・引用符・改行・前後の空白があれば引用符で囲む', () => {
    const d = (t: string): string => decode(encodeCsvField(t, 'utf-8') ?? new Uint8Array(0));
    expect(d('abc')).toBe('abc');
    expect(d('a,b')).toBe('"a,b"');
    expect(d('say "hi"')).toBe('"say ""hi"""');
    expect(d(' x')).toBe('" x"');
    expect(d('')).toBe('');
  });

  it('Shift_JIS のファイルには Shift_JIS で書く。書けない文字・UTF-16 は null', () => {
    // 「表」= 0x95 0x5c
    expect(Array.from(encodeCsvField('表', 'shift_jis') ?? [])).toEqual([0x95, 0x5c]);
    expect(encodeCsvField('😀', 'shift_jis')).toBeNull();
    expect(encodeCsvField('a', 'utf-16le')).toBeNull();
  });

  it('混ざる行の打った値の列は、その値で書く（欄が足りなければ足す）', () => {
    const o = encode('a,1\n');
    const t = encode('a,2\n');
    const out = composeCsv(o, t, [
      { kind: 'mixed', oursRow: 0, theirsRow: 0, theirsCols: new Set(), edits: new Map([[1, encode('"x,y"')], [3, encode('z')]]) },
    ]);
    expect(decode(out)).toBe('a,"x,y",,z\n');
  });
});
