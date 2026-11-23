/**
 * 入力の検査部品（docs/08-refactor-plan.md 4.3）。
 *
 * プロセスの境界を越えて届いた値（renderer から main へ、設定ファイルから main へ）は、
 * 型の上では何であれ**実際には何が入っているか分からない**。ここの部品で形を確かめ、
 * 通ったものだけに型を与える。型と検査を同じ定義から得るので、片方だけが古くなることがない。
 *
 * 依存ゼロ。Node も DOM も使わない（main / preload / renderer のどこからでも読める）。
 *
 * 約束:
 *   - 例外を投げない。結果は `ParseResult` で返す
 *   - 失敗は「どこが（path）・なぜ（reason）」を返す。値そのものは理由に含めない
 *     （資格情報の入った文字列をエラー文に写さないため）
 *   - オブジェクトは**宣言した欄だけ**を写した新しいオブジェクトにする（知らない欄は捨てる）
 *   - 文字列と配列には必ず上限がある（指定しなければ既定の上限）
 */

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly path: string; readonly reason: string };

export interface Schema<T> {
  /** 値を検査する。`path` は失敗の場所を示すための、呼び出し元から見た位置。 */
  parse(value: unknown, path: string): ParseResult<T>;
}

/** オブジェクトの欄として省略できるもの（`optional()` が作る）。 */
export interface OptionalSchema<T> extends Schema<T> {
  readonly optional: true;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export type Shape = Readonly<Record<string, Schema<unknown>>>;

type OptionalKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends { readonly optional: true } ? K : never;
}[keyof S];

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** `object()` の結果の型。省略できる欄は `?` になる（undefined を明示的に持つ形にはしない）。 */
export type ObjectOf<S extends Shape> = Simplify<
  { readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & {
    readonly [K in OptionalKeys<S>]?: Infer<S[K]>;
  }
>;

/** 指定が無いときの文字列の上限（UTF-16 の符号単位）。 */
export const DEFAULT_MAX_STRING = 65_536;
/** 指定が無いときの配列の上限。 */
export const DEFAULT_MAX_ITEMS = 10_000;
/** 指定が無いときの辞書のキー数の上限。 */
export const DEFAULT_MAX_KEYS = 1_000;

const pass = <T>(value: T): ParseResult<T> => ({ ok: true, value });
const reject = (path: string, reason: string): ParseResult<never> => ({ ok: false, path, reason });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export interface StringOptions {
  readonly min?: number;
  readonly max?: number;
}

export function string(options: StringOptions = {}): Schema<string> {
  const min = options.min ?? 0;
  const max = options.max ?? DEFAULT_MAX_STRING;
  return {
    parse(value, path) {
      if (typeof value !== 'string') return reject(path, '文字列ではありません');
      if (value.length < min) return reject(path, `短すぎます（${String(min)} 文字以上）`);
      if (value.length > max) return reject(path, `長すぎます（${String(max)} 文字まで）`);
      return pass(value);
    },
  };
}

export interface NumberOptions {
  readonly min?: number;
  readonly max?: number;
}

/** 安全な整数（小数・NaN・無限大・2^53 以上を通さない）。添字や件数に使う。 */
export function int(options: NumberOptions = {}): Schema<number> {
  return {
    parse(value, path) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return reject(path, '整数ではありません');
      if (options.min !== undefined && value < options.min) return reject(path, `小さすぎます（${String(options.min)} 以上）`);
      if (options.max !== undefined && value > options.max) return reject(path, `大きすぎます（${String(options.max)} 以下）`);
      return pass(value);
    },
  };
}

/** 有限の数（NaN・無限大を通さない）。比率などに使う。 */
export function number(options: NumberOptions = {}): Schema<number> {
  return {
    parse(value, path) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return reject(path, '数値ではありません');
      if (options.min !== undefined && value < options.min) return reject(path, `小さすぎます（${String(options.min)} 以上）`);
      if (options.max !== undefined && value > options.max) return reject(path, `大きすぎます（${String(options.max)} 以下）`);
      return pass(value);
    },
  };
}

export function boolean(): Schema<boolean> {
  return {
    parse(value, path) {
      return typeof value === 'boolean' ? pass(value) : reject(path, '真偽値ではありません');
    },
  };
}

/** 決まった値のどれか（文字列の列挙など）。 */
export function oneOf<const V extends readonly (string | number | boolean | null)[]>(...values: V): Schema<V[number]> {
  return {
    parse(value, path) {
      for (const candidate of values) {
        if (candidate === value) return pass(candidate as V[number]);
      }
      return reject(path, '決められた値のどれでもありません');
    },
  };
}

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return {
    parse(value, path) {
      return value === null ? pass(null) : inner.parse(value, path);
    },
  };
}

/**
 * オブジェクトの欄を省略できるようにする。**欄が無い**か `undefined` なら、結果にもその欄を作らない。
 * `object()` の中でだけ意味を持つ。
 */
export function optional<T>(inner: Schema<T>): OptionalSchema<T> {
  return { optional: true, parse: (value, path) => inner.parse(value, path) };
}

export interface ArrayOptions {
  readonly min?: number;
  readonly max?: number;
}

export function array<T>(item: Schema<T>, options: ArrayOptions = {}): Schema<readonly T[]> {
  const min = options.min ?? 0;
  const max = options.max ?? DEFAULT_MAX_ITEMS;
  return {
    parse(value, path) {
      if (!Array.isArray(value)) return reject(path, '配列ではありません');
      if (value.length < min) return reject(path, `要素が少なすぎます（${String(min)} 件以上）`);
      if (value.length > max) return reject(path, `要素が多すぎます（${String(max)} 件まで）`);
      const out: T[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const parsed = item.parse(value[i], `${path}[${String(i)}]`);
        if (!parsed.ok) return parsed;
        out.push(parsed.value);
      }
      return pass(out);
    },
  };
}

/**
 * 決まった欄を持つオブジェクト。**宣言した欄だけ**を写した新しいオブジェクトを返す。
 * 知らない欄は黙って捨てる（古い版・新しい版の相手が余分な欄を付けてきても壊れない）。
 */
export function object<S extends Shape>(shape: S): Schema<ObjectOf<S>> {
  const keys = Object.keys(shape);
  return {
    parse(value, path) {
      if (!isPlainObject(value)) return reject(path, 'オブジェクトではありません');
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        const field = shape[key];
        if (field === undefined) continue;
        const at = path === '' ? key : `${path}.${key}`;
        const present = own(value, key) && value[key] !== undefined;
        if (!present) {
          if ((field as { optional?: unknown }).optional === true) continue;
          return reject(at, '欄がありません');
        }
        const parsed = field.parse(value[key], at);
        if (!parsed.ok) return parsed;
        out[key] = parsed.value;
      }
      return pass(out as ObjectOf<S>);
    },
  };
}

export interface RecordOptions {
  readonly maxKeys?: number;
  /** キーの検査（既定は長さの上限だけ）。 */
  readonly key?: Schema<string>;
}

/** キーが決まっていない辞書（リポジトリのパス → 値、など）。 */
export function record<T>(value: Schema<T>, options: RecordOptions = {}): Schema<Readonly<Record<string, T>>> {
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const keySchema = options.key ?? string({ max: 4096 });
  return {
    parse(input, path) {
      if (!isPlainObject(input)) return reject(path, 'オブジェクトではありません');
      const keys = Object.keys(input);
      if (keys.length > maxKeys) return reject(path, `キーが多すぎます（${String(maxKeys)} 件まで）`);
      // プロトタイプの無い入れ物に写す（`__proto__` というキーが来ても、ただの欄として扱われる）
      const out = Object.create(null) as Record<string, T>;
      for (const key of keys) {
        const at = `${path}[${JSON.stringify(key)}]`;
        const parsedKey = keySchema.parse(key, at);
        if (!parsedKey.ok) return parsedKey;
        const parsed = value.parse(input[key], at);
        if (!parsed.ok) return parsed;
        out[parsedKey.value] = parsed.value;
      }
      return pass(out);
    },
  };
}

/**
 * 判別できる共用体。`tag` の欄の値で形が決まる。
 *
 * 例: `tagged('kind', { all: {}, paths: { paths: array(string()) } })`
 */
export function tagged<Tag extends string, V extends Readonly<Record<string, Shape>>>(
  tag: Tag,
  variants: V,
): Schema<{ [K in keyof V & string]: Simplify<{ readonly [P in Tag]: K } & ObjectOf<V[K]>> }[keyof V & string]> {
  type Out = { [K in keyof V & string]: Simplify<{ readonly [P in Tag]: K } & ObjectOf<V[K]>> }[keyof V & string];
  const schemas = new Map<string, Schema<unknown>>();
  for (const name of Object.keys(variants)) {
    const shape = variants[name];
    if (shape !== undefined) schemas.set(name, object(shape));
  }
  return {
    parse(value, path) {
      if (!isPlainObject(value)) return reject(path, 'オブジェクトではありません');
      const at = path === '' ? tag : `${path}.${tag}`;
      const name = own(value, tag) ? value[tag] : undefined;
      if (typeof name !== 'string') return reject(at, '欄がありません');
      const schema = schemas.get(name);
      if (schema === undefined) return reject(at, '決められた値のどれでもありません');
      const parsed = schema.parse(value, path);
      if (!parsed.ok) return parsed;
      return pass({ ...(parsed.value as object), [tag]: name } as Out);
    },
  };
}

/** 先に通ったものを採る。どれも通らなければ、最後の理由を返す。 */
export function union<const S extends readonly Schema<unknown>[]>(...schemas: S): Schema<Infer<S[number]>> {
  return {
    parse(value, path) {
      let last: ParseResult<never> = reject(path, 'どの形にも当てはまりません');
      for (const schema of schemas) {
        const parsed = schema.parse(value, path);
        if (parsed.ok) return parsed as ParseResult<Infer<S[number]>>;
        last = parsed;
      }
      return last;
    },
  };
}

/**
 * 形を見ないで通す。**通した先で必ず検査すること**（文脈が無いと検査できない入力のための逃げ道。
 * 例: 表示中の比較と突き合わせないと範囲が決まらない座標）。
 */
export function unchecked(): Schema<unknown> {
  return { parse: (value) => pass(value) };
}

/** 通った値に、追加の条件を課す。条件を満たさなければ `reason` で断る。 */
export function refine<T>(inner: Schema<T>, check: (value: T) => boolean, reason: string): Schema<T> {
  return {
    parse(value, path) {
      const parsed = inner.parse(value, path);
      if (!parsed.ok) return parsed;
      return check(parsed.value) ? parsed : reject(path, reason);
    },
  };
}

/** 失敗を 1 行の文にする（場所が空ならば理由だけ）。 */
export function describeFailure(failure: { readonly path: string; readonly reason: string }): string {
  return failure.path === '' ? failure.reason : `${failure.path}: ${failure.reason}`;
}
