import { describe, expect, it } from 'vitest';
import {
  array,
  boolean,
  describeFailure,
  int,
  nullable,
  number,
  object,
  oneOf,
  optional,
  record,
  refine,
  string,
  tagged,
  unchecked,
  union,
  type Infer,
} from '../src/index.js';

const ok = <T>(value: T) => ({ ok: true, value });

describe('スキーマ（入力の検査部品）', () => {
  it('文字列は型と長さを見る', () => {
    const s = string({ min: 1, max: 3 });
    expect(s.parse('ab', 'x')).toEqual(ok('ab'));
    expect(s.parse('', 'x').ok).toBe(false);
    expect(s.parse('abcd', 'x').ok).toBe(false);
    expect(s.parse(1, 'x').ok).toBe(false);
    expect(s.parse(null, 'x').ok).toBe(false);
  });

  it('整数は小数・NaN・無限大・範囲外を通さない', () => {
    const s = int({ min: 0, max: 10 });
    expect(s.parse(0, 'n')).toEqual(ok(0));
    expect(s.parse(10, 'n')).toEqual(ok(10));
    for (const bad of [-1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '1', null]) {
      expect(s.parse(bad, 'n').ok).toBe(false);
    }
  });

  it('数値は NaN と無限大を通さない', () => {
    const s = number({ min: 0.1, max: 0.9 });
    expect(s.parse(0.5, 'r')).toEqual(ok(0.5));
    for (const bad of [0, 1, Number.NaN, Number.NEGATIVE_INFINITY, '0.5']) {
      expect(s.parse(bad, 'r').ok).toBe(false);
    }
  });

  it('列挙は決めた値だけを通す', () => {
    const s = oneOf('staged', 'unstaged', 'combined');
    expect(s.parse('staged', 'side')).toEqual(ok('staged'));
    expect(s.parse('other', 'side').ok).toBe(false);
    expect(s.parse(undefined, 'side').ok).toBe(false);
  });

  it('オブジェクトは宣言した欄だけを写し、知らない欄を捨てる', () => {
    const s = object({ path: string(), staged: boolean() });
    const parsed = s.parse({ path: 'a.txt', staged: true, extra: 'x' }, '');
    expect(parsed).toEqual(ok({ path: 'a.txt', staged: true }));
  });

  it('省略できる欄は、無ければ結果にも作らない', () => {
    const s = object({ name: string(), note: optional(string()) });
    const without = s.parse({ name: 'a' }, '');
    expect(without).toEqual(ok({ name: 'a' }));
    expect(without.ok && 'note' in without.value).toBe(false);
    expect(s.parse({ name: 'a', note: undefined }, '')).toEqual(ok({ name: 'a' }));
    expect(s.parse({ name: 'a', note: 'n' }, '')).toEqual(ok({ name: 'a', note: 'n' }));
    expect(s.parse({ name: 'a', note: 1 }, '').ok).toBe(false);
  });

  it('必須の欄が無い・オブジェクトでないものを断る', () => {
    const s = object({ path: string() });
    expect(s.parse({}, 'req').ok).toBe(false);
    expect(s.parse(null, 'req').ok).toBe(false);
    expect(s.parse([], 'req').ok).toBe(false);
    expect(s.parse('x', 'req').ok).toBe(false);
  });

  it('失敗は場所と理由を返し、値そのものは含めない', () => {
    const s = object({ items: array(object({ index: int({ min: 0 }) })) });
    const parsed = s.parse({ items: [{ index: 0 }, { index: 'secret-token' }] }, 'req');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.path).toBe('req.items[1].index');
    expect(describeFailure(parsed)).toBe('req.items[1].index: 整数ではありません');
    expect(describeFailure(parsed)).not.toContain('secret-token');
  });

  it('配列は件数の上限を持つ', () => {
    const s = array(string(), { max: 2 });
    expect(s.parse(['a', 'b'], 'p')).toEqual(ok(['a', 'b']));
    expect(s.parse(['a', 'b', 'c'], 'p').ok).toBe(false);
    expect(s.parse('ab', 'p').ok).toBe(false);
  });

  it('null を許すのは nullable だけ', () => {
    expect(nullable(string()).parse(null, 'k')).toEqual(ok(null));
    expect(nullable(string()).parse('x', 'k')).toEqual(ok('x'));
    expect(string().parse(null, 'k').ok).toBe(false);
  });

  it('辞書はキーの数に上限があり、__proto__ をただの欄として扱う', () => {
    const s = record(string(), { maxKeys: 2 });
    expect(s.parse({ a: '1', b: '2' }, 'd').ok).toBe(true);
    expect(s.parse({ a: '1', b: '2', c: '3' }, 'd').ok).toBe(false);
    expect(s.parse({ a: 1 }, 'd').ok).toBe(false);

    const polluted = s.parse(JSON.parse('{"__proto__": "x"}'), 'd');
    expect(polluted.ok).toBe(true);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call({}, 'polluted')).toBe(false);
  });

  it('判別できる共用体は、札の値で形を決める', () => {
    const target = tagged('kind', {
      all: {},
      paths: { paths: array(string()) },
    });
    expect(target.parse({ kind: 'all' }, 't')).toEqual(ok({ kind: 'all' }));
    expect(target.parse({ kind: 'paths', paths: ['a'] }, 't')).toEqual(ok({ kind: 'paths', paths: ['a'] }));
    expect(target.parse({ kind: 'paths' }, 't').ok).toBe(false);
    expect(target.parse({ kind: 'other' }, 't').ok).toBe(false);
    expect(target.parse({}, 't').ok).toBe(false);

    // 型の確認（コンパイルが通ること自体が検証）
    const value: Infer<typeof target> = { kind: 'paths', paths: ['a'] };
    expect(value.kind).toBe('paths');
  });

  it('union は先に通ったものを採る', () => {
    const s = union(string(), int());
    expect(s.parse('a', 'u')).toEqual(ok('a'));
    expect(s.parse(1, 'u')).toEqual(ok(1));
    expect(s.parse(true, 'u').ok).toBe(false);
  });

  it('refine は通った値に条件を足す', () => {
    const oid = refine(string({ max: 64 }), (v) => /^[0-9a-f]{4,64}$/i.test(v), 'コミット id の形ではありません');
    expect(oid.parse('abc123', 'oid').ok).toBe(true);
    expect(oid.parse('HEAD~3', 'oid').ok).toBe(false);
    expect(oid.parse('--upload-pack=x', 'oid').ok).toBe(false);
  });

  it('unchecked は何でも通す（通した先で検査する前提）', () => {
    expect(unchecked().parse({ any: [1, 2] }, 'x')).toEqual(ok({ any: [1, 2] }));
  });
});
