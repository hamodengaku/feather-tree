import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildConflictFile,
  conflictFileOf,
  hasConflictMarkers,
  lineText,
  readConflictFile,
  resolveConflictBlock,
  scanConflictMarkers,
  type ConflictScan,
} from '../src/index.js';
import { commitAll, createRepo, type TestRepo } from '@feathertree/testkit';

const LF = String.fromCharCode(10);
const CRLF = String.fromCharCode(13) + String.fromCharCode(10);

const encoder = new TextEncoder();
const enc = (text: string): Uint8Array => encoder.encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const scanText = (text: string): ConflictScan => scanConflictMarkers(enc(text));
const linesOf = (scan: ConflictScan): string[] =>
  Array.from({ length: scan.lineCount }, (_, k) => lineText(scan, k));

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * 実際のマージで衝突を作る。
 *
 * マーカーの形（`<<<<<<< HEAD` 等）を手書きの文字列で決め打ちにしないため、
 * **git に書かせたファイル**で解析を検証する。ラベルや区切りの細部が git の版で
 * 変わったら、ここが落ちて気づける。
 */
async function makeConflict(
  fx: TestRepo,
  base: string | Uint8Array,
  ours: string | Uint8Array,
  theirs: string | Uint8Array,
  file = 'f.txt',
): Promise<void> {
  await fx.write(file, base);
  await commitAll(fx, 'base');
  await fx.run('switch', '-c', 'feature');
  await fx.write(file, theirs);
  await commitAll(fx, 'theirs');
  await fx.run('switch', 'main');
  await fx.write(file, ours);
  await commitAll(fx, 'ours');
  // 衝突するので exit != 0。ここでは失敗が期待値なので握り潰す
  await fx.run('merge', 'feature').catch(() => undefined);
}

const readBytes = async (fx: TestRepo, file = 'f.txt'): Promise<Uint8Array> =>
  new Uint8Array(await readFile(join(fx.dir, file)));

describe('コンフリクトマーカーの走査（git が書いたファイル）', () => {
  let fx: TestRepo;

  beforeEach(async () => {
    fx = await createRepo();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  it('衝突ブロックの位置・ラベル・各側の行数を返す', async () => {
    await makeConflict(
      fx,
      ['a', 'b', 'c', 'd', 'e'].join(LF) + LF,
      ['a', 'b', 'OURS', 'd', 'e'].join(LF) + LF,
      ['a', 'b', 'THEIRS', 'd', 'e'].join(LF) + LF,
    );

    const scan = scanConflictMarkers(await readBytes(fx));
    expect(scan.malformed).toBe(false);
    expect(scan.blocks).toHaveLength(1);

    const block = scan.blocks[0];
    expect(block?.ourLabel).toBe('HEAD');
    expect(block?.theirLabel).toBe('feature');
    expect(block?.baseLine).toBeNull();
    expect(block?.ourCount).toBe(1);
    expect(block?.theirCount).toBe(1);

    // 行番号は 1 始まり。マーカー行そのものを指す
    const lines = linesOf(scan);
    expect(lines[(block?.startLine ?? 1) - 1]).toBe('<<<<<<< HEAD');
    expect(lines[(block?.separatorLine ?? 1) - 1]).toBe('=======');
    expect(lines[(block?.endLine ?? 1) - 1]).toBe('>>>>>>> feature');
  });

  it('diff3 スタイルでは共通祖先も取れる', async () => {
    await fx.run('config', 'merge.conflictStyle', 'diff3');
    await makeConflict(
      fx,
      ['a', 'BASE', 'c'].join(LF) + LF,
      ['a', 'OURS', 'c'].join(LF) + LF,
      ['a', 'THEIRS', 'c'].join(LF) + LF,
    );

    const scan = scanConflictMarkers(await readBytes(fx));
    const block = scan.blocks[0];
    expect(block?.baseLine).not.toBeNull();
    expect(block?.baseCount).toBe(1);
    expect(block?.baseLabel).not.toBeNull();
    expect(linesOf(scan)[block?.baseLine ?? 1]).toBe('BASE');
  });

  it('ours の採用でマーカーと theirs が消え、git から見ても素の内容になる', async () => {
    await makeConflict(
      fx,
      ['a', 'b', 'c'].join(LF) + LF,
      ['a', 'OURS', 'c'].join(LF) + LF,
      ['a', 'THEIRS', 'c'].join(LF) + LF,
    );

    const scan = scanConflictMarkers(await readBytes(fx));
    const block = scan.blocks[0];
    if (block === undefined) throw new Error('ブロックが取れていない');

    const resolved = resolveConflictBlock(scan, block, 'ours');
    expect(dec(resolved)).toBe(['a', 'OURS', 'c'].join(LF) + LF);
    // 解決後のファイルにマーカーは残らない
    expect(conflictFileOf('f.txt', resolved).sections).toEqual([]);
  });

  it('複数の衝突のうち 1 件だけを採用しても、他の衝突は手つかずで残る', async () => {
    // 2 箇所を離す。近すぎると git が 1 つのブロックにまとめてしまう
    const fill = ['c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'];
    const build = (first: string, second: string): string => ['a', first, ...fill, second, 'z'].join(LF) + LF;

    await makeConflict(fx, build('b', 'y'), build('O1', 'O2'), build('T1', 'T2'));

    const scan = scanConflictMarkers(await readBytes(fx));
    expect(scan.blocks).toHaveLength(2);
    const second = scan.blocks[1];
    if (second === undefined) throw new Error('ブロックが取れていない');

    const after = scanConflictMarkers(resolveConflictBlock(scan, second, 'theirs'));
    expect(after.blocks).toHaveLength(1);
    // 残ったのは 1 件目（O1 / T1 の衝突）
    const lines = linesOf(after);
    expect(lines).toContain('O1');
    expect(lines).toContain('T1');
    // 2 件目は theirs だけが残った
    expect(lines).toContain('T2');
    expect(lines).not.toContain('O2');
  });

  it('Shift_JIS・CRLF のファイルを git が衝突させても、採用で選ばなかった部分のバイト列は変わらない', async () => {
    // 「表」（0x95 0x5C）と「ポ」（0x83 0x7C）は 2 バイト目が ASCII の記号と同じ値になる
    const sjis = (...codes: number[]): Uint8Array => Uint8Array.from(codes);
    const crlf = enc(CRLF);
    const line = (body: Uint8Array | string): Uint8Array => concat(typeof body === 'string' ? enc(body) : body, crlf);
    const HYOU = sjis(0x95, 0x5c);
    const PO = sjis(0x83, 0x7c);
    const A = sjis(0x82, 0xa0);
    const file = (middle: Uint8Array): Uint8Array =>
      concat(line(HYOU), line('b'), line(middle), line('d'), line(PO));

    await makeConflict(fx, file(enc('c')), file(A), file(concat(PO, HYOU)));
    const before = await readBytes(fx);
    const scan = scanConflictMarkers(before);
    const block = scan.blocks[0];
    if (block === undefined) throw new Error('ブロックが取れていない');

    const resolved = resolveConflictBlock(scan, block, 'theirs');
    expect(Array.from(resolved)).toEqual(Array.from(file(concat(PO, HYOU))));
    // マーカーより前と後ろのバイト列は、元のファイルのものそのまま
    const head = before.subarray(0, scan.lineStarts[block.startLine - 1]);
    const tail = before.subarray(scan.lineStarts[block.endLine]);
    expect(Array.from(resolved.subarray(0, head.length))).toEqual(Array.from(head));
    expect(Array.from(resolved.subarray(resolved.length - tail.length))).toEqual(Array.from(tail));
  });

  it('作業ツリーにファイルが無ければ null（削除との衝突）', async () => {
    await fx.write('f.txt', 'x' + LF);
    await commitAll(fx, 'init');
    expect(await readConflictFile(fx.ctx, 'missing.txt')).toBeNull();
  });

  it('バイナリは binary で返し、ブロックを作らない', async () => {
    await fx.write('bin.dat', 'ab' + String.fromCharCode(0) + 'cd');
    const file = await readConflictFile(fx.ctx, 'bin.dat');
    expect(file?.binary).toBe(true);
    expect(file?.sections).toEqual([]);
  });
});

describe('コンフリクトマーカーの走査（純関数）', () => {
  const marker = (n: number, ch: string): string => ch.repeat(n);

  it('ブロックの外にある ======= は本文として扱う（Markdown の見出し下線）', () => {
    const scan = scanText(['# 見出し', marker(7, '='), '本文'].join(LF) + LF);
    expect(scan.blocks).toEqual([]);
    expect(scan.malformed).toBe(false);
    expect(hasConflictMarkers(scan)).toBe(false);
  });

  it('閉じていないマーカーは malformed', () => {
    const scan = scanText([marker(7, '<') + ' HEAD', 'ours', 'まだ閉じていない'].join(LF) + LF);
    expect(scan.malformed).toBe(true);
    expect(scan.blocks).toEqual([]);
    // 壊れていても「マーカーが残っている」ことは分かる（Unity の表示に使う）
    expect(hasConflictMarkers(scan)).toBe(true);
  });

  it('入れ子のマーカーは malformed（どちらの側の本文か決められない）', () => {
    const text =
      [marker(7, '<') + ' HEAD', marker(7, '<') + ' 入れ子', marker(7, '='), 'theirs', marker(7, '>') + ' feature'].join(LF) + LF;
    expect(scanText(text).malformed).toBe(true);
  });

  it('8 文字以上の記号はマーカーと見なさない（長さは 7 固定）', () => {
    const scan = scanText([marker(8, '<'), 'ours', marker(7, '='), 'theirs', marker(7, '>')].join(LF) + LF);
    expect(scan.blocks).toEqual([]);
    expect(scan.malformed).toBe(false);
  });

  it('7 文字の後ろに空白以外が続く行はマーカーと見なさない', () => {
    const scan = scanText([marker(7, '<') + 'x', 'ours', marker(7, '='), 'theirs', marker(7, '>')].join(LF) + LF);
    expect(scan.blocks).toEqual([]);
    expect(hasConflictMarkers(scan)).toBe(false);
  });

  it('CRLF は行ごとに保たれる（採用しても改行コードが置き換わらない）', () => {
    const text = ['a', marker(7, '<') + ' HEAD', 'OURS', marker(7, '='), 'THEIRS', marker(7, '>') + ' feature', 'z'].join(CRLF) + CRLF;
    const scan = scanText(text);
    const block = scan.blocks[0];
    if (block === undefined) throw new Error('ブロックが取れていない');
    expect(dec(resolveConflictBlock(scan, block, 'theirs'))).toBe(['a', 'THEIRS', 'z'].join(CRLF) + CRLF);
  });

  it('BOM・CRLF と LF の混在・Shift_JIS の本文を、選ばなかった部分も含めてバイトのまま保つ', () => {
    const bom = Uint8Array.of(0xef, 0xbb, 0xbf);
    const sjisOurs = Uint8Array.of(0x95, 0x5c, 0x83, 0x7c); // 「表ポ」
    const sjisTheirs = Uint8Array.of(0x82, 0xa0); // 「あ」
    const sjisTail = Uint8Array.of(0x82, 0xa2); // 「い」
    const head = concat(bom, enc('a' + CRLF + 'b' + LF));
    const tail = concat(enc('c' + CRLF), sjisTail, enc(LF + marker(7, '<') + ' HEAD' + LF + 'x' + LF + marker(7, '=') + LF + 'y' + LF + marker(7, '>') + ' t' + LF));
    const bytes = concat(
      head,
      enc(marker(7, '<') + ' HEAD' + CRLF),
      sjisOurs,
      enc(CRLF + marker(7, '=') + CRLF),
      sjisTheirs,
      enc(CRLF + marker(7, '>') + ' feature' + CRLF),
      tail,
    );

    const scan = scanConflictMarkers(bytes);
    expect(scan.blocks).toHaveLength(2);
    const first = scan.blocks[0];
    if (first === undefined) throw new Error('ブロックが取れていない');

    const ours = resolveConflictBlock(scan, first, 'ours');
    expect(Array.from(ours)).toEqual(Array.from(concat(head, sjisOurs, enc(CRLF), tail)));
    const both = resolveConflictBlock(scan, first, 'theirs-ours');
    expect(Array.from(both)).toEqual(Array.from(concat(head, sjisTheirs, enc(CRLF), sjisOurs, enc(CRLF), tail)));
    // 2 つ目の衝突は手つかずで残る
    expect(scanConflictMarkers(ours).blocks).toHaveLength(1);
  });

  it('末尾に改行の無いファイルでは、採用しても改行が増えない', () => {
    const text = ['a', marker(7, '<') + ' HEAD', 'OURS', marker(7, '='), 'THEIRS', marker(7, '>') + ' f'].join(LF);
    const scan = scanText(text);
    const block = scan.blocks[0];
    if (block === undefined) throw new Error('ブロックが取れていない');
    expect(dec(resolveConflictBlock(scan, block, 'ours'))).toBe(['a', 'OURS'].join(LF));

    const crlf = ['a', marker(7, '<') + ' HEAD', 'OURS', marker(7, '='), 'THEIRS', marker(7, '>') + ' f'].join(CRLF);
    const scanCrlf = scanText(crlf);
    const blockCrlf = scanCrlf.blocks[0];
    if (blockCrlf === undefined) throw new Error('ブロックが取れていない');
    expect(dec(resolveConflictBlock(scanCrlf, blockCrlf, 'theirs'))).toBe(['a', 'THEIRS'].join(CRLF));
  });

  it('両方を残す 2 つは、順序だけが違う', () => {
    const scan = scanText([marker(7, '<') + ' HEAD', 'O', marker(7, '='), 'T', marker(7, '>') + ' f'].join(LF) + LF);
    const block = scan.blocks[0];
    if (block === undefined) throw new Error('ブロックが取れていない');
    expect(dec(resolveConflictBlock(scan, block, 'ours-theirs'))).toBe(['O', 'T'].join(LF) + LF);
    expect(dec(resolveConflictBlock(scan, block, 'theirs-ours'))).toBe(['T', 'O'].join(LF) + LF);
  });

  it('片側が空の衝突（追加と削除の衝突）も採用できる', () => {
    const scan = scanText([marker(7, '<') + ' HEAD', marker(7, '='), 'T', marker(7, '>') + ' f', 'z'].join(LF) + LF);
    const block = scan.blocks[0];
    if (block === undefined) throw new Error('ブロックが取れていない');
    expect(block.ourCount).toBe(0);
    expect(dec(resolveConflictBlock(scan, block, 'ours'))).toBe('z' + LF);
  });

  it('行の本文は終端記号を除いて読む（CRLF・LF・末尾の改行なし）', () => {
    const scan = scanText('a' + CRLF + 'b' + LF + 'c');
    expect(linesOf(scan)).toEqual(['a', 'b', 'c']);
    expect(scan.lineCount).toBe(3);
  });
});

describe('コンフリクトの表示用の組み立て', () => {
  const marker = (n: number, ch: string): string => ch.repeat(n);
  const sample = (): string =>
    [
      'ctx1',
      'ctx2',
      'ctx3',
      'ctx4',
      marker(7, '<') + ' HEAD',
      'O',
      marker(7, '='),
      'T',
      marker(7, '>') + ' feature',
      'tail1',
      'tail2',
      'tail3',
      'tail4',
    ].join(LF) + LF;

  it('衝突の前後に文脈行を付け、行番号は作業ツリーのもの', () => {
    const file = buildConflictFile('f.txt', scanText(sample()), { contextLines: 2 });
    expect(file.sections).toHaveLength(1);

    const section = file.sections[0];
    expect(section?.startLine).toBe(5);
    expect(section?.endLine).toBe(9);

    const kinds = section?.lines.map((l) => `${String(l.lineNo)}:${l.kind}`) ?? [];
    expect(kinds).toEqual([
      '3:context',
      '4:context',
      '5:marker',
      '6:ours',
      '7:marker',
      '8:theirs',
      '9:marker',
      '10:context',
      '11:context',
    ]);
  });

  it('行数上限を超えたら truncated を立てて切る', () => {
    const file = buildConflictFile('f.txt', scanText(sample()), { contextLines: 2, maxLines: 4 });
    expect(file.truncated).toBe(true);
    expect(file.sections[0]?.truncated).toBe(true);
    expect(file.sections[0]?.lines).toHaveLength(4);
  });

  it('隣り合う衝突の文脈行は重複しない', () => {
    const text =
      [
        marker(7, '<') + ' HEAD',
        'O1',
        marker(7, '='),
        'T1',
        marker(7, '>') + ' f',
        'between',
        marker(7, '<') + ' HEAD',
        'O2',
        marker(7, '='),
        'T2',
        marker(7, '>') + ' f',
      ].join(LF) + LF;

    const file = buildConflictFile('f.txt', scanText(text), { contextLines: 3 });
    const shown = file.sections.flatMap((s) => s.lines.map((l) => l.lineNo));
    expect(new Set(shown).size).toBe(shown.length);
  });

  it('マーカーが壊れていても、読めたところまでは表示に載せる', () => {
    const text =
      [marker(7, '<') + ' HEAD', 'O1', marker(7, '='), 'T1', marker(7, '>') + ' f', marker(7, '<') + ' HEAD', '閉じていない'].join(LF) + LF;

    const scan = scanText(text);
    expect(scan.malformed).toBe(true);
    const file = buildConflictFile('f.txt', scan, {});
    expect(file.malformed).toBe(true);
    expect(file.sections).toHaveLength(1);
  });
});
