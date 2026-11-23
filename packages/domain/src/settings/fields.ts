/**
 * 設定の項目の定義に使う部品（docs/08-refactor-plan.md 4.9）。
 *
 * 項目 1 つを「既定値」と「正規化（不正な値は既定値にする）」の組で表す。型・既定値・検査は、
 * この定義 1 つから導く（以前は、型・既定値・正規化・DTO・renderer の上下限が別々に書かれていた）。
 *
 * 設定ファイルは人間が手で編集しうるし、古いバージョンの残骸も入る。正規化は**必ず有効な値を返す**
 * （起動を止めない）。依存なしの純関数。
 */
export interface Field<T> {
  readonly default: T;
  /** 生の値を有効な値にする。型や範囲が合わなければ既定値。 */
  normalize(raw: unknown): T;
  /**
   * 生の値がそのまま有効か（更新の要求の検査用）。`normalize` は範囲の外を黙って丸めるが、
   * 更新では「丸めて受け付けた」ことを隠さないために、合わない値は断れるようにする。
   */
  accepts(raw: unknown): boolean;
}

export type FieldMap = Readonly<Record<string, Field<unknown>>>;
export type ValuesOf<M extends FieldMap> = { readonly [K in keyof M]: M[K] extends Field<infer T> ? T : never };

export function bool(defaultValue: boolean): Field<boolean> {
  return {
    default: defaultValue,
    normalize: (raw) => (typeof raw === 'boolean' ? raw : defaultValue),
    accepts: (raw) => typeof raw === 'boolean',
  };
}

export interface IntField extends Field<number> {
  readonly min: number;
  readonly max: number;
}

/** 整数。範囲の外は端へ丸め、数でなければ既定値。 */
export function int(defaultValue: number, min: number, max: number): IntField {
  return {
    default: defaultValue,
    min,
    max,
    normalize: (raw) => {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return defaultValue;
      return Math.min(max, Math.max(min, Math.round(raw)));
    },
    accepts: (raw) => typeof raw === 'number' && Number.isFinite(raw),
  };
}

export interface ChoiceField<T extends string> extends Field<T> {
  readonly choices: readonly T[];
}

export function oneOf<const T extends string>(choices: readonly T[], defaultValue: T): ChoiceField<T> {
  const has = (raw: unknown): raw is T => typeof raw === 'string' && (choices as readonly string[]).includes(raw);
  return { default: defaultValue, choices, normalize: (raw) => (has(raw) ? raw : defaultValue), accepts: has };
}

/** 文字列か null。空文字列・長すぎる・制御文字入りは null。 */
export function nullableText(maxLength: number): Field<string | null> {
  const clean = (raw: unknown): string | null => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength) return null;
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return null;
    }
    return raw;
  };
  return { default: null, normalize: clean, accepts: (raw) => raw === null || clean(raw) !== null };
}

/** 0 以上の整数か null（時刻など）。小数は丸める。 */
export function nullableCount(): Field<number | null> {
  const clean = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  return { default: null, normalize: clean, accepts: (raw) => raw === null || clean(raw) !== null };
}

/** 範囲つきの小数か null（比率など）。範囲の外は端へ丸める。 */
export function nullableRatio(min: number, max: number): Field<number | null> & { readonly min: number; readonly max: number } {
  const clean = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : null;
  return { default: null, min, max, normalize: clean, accepts: (raw) => raw === null || clean(raw) !== null };
}

/** 文字列の配列（件数と 1 件の長さに上限）。文字列でない要素は捨てる。 */
export function textList(maxItems: number, maxLength: number): Field<readonly string[]> {
  const clean = (raw: unknown): readonly string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      if (out.length >= maxItems) break;
      if (typeof item === 'string' && item.length > 0 && item.length <= maxLength) out.push(item);
    }
    return out;
  };
  return { default: [], normalize: clean, accepts: (raw) => Array.isArray(raw) };
}

/** 定義から既定値の組を作る。 */
export function defaultsOf<M extends FieldMap>(fields: M): ValuesOf<M> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) out[key] = fields[key]?.default;
  return out as ValuesOf<M>;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

/** 生の値を、定義どおりの組にする。欠けている・不正な項目は既定値。知らない項目は捨てる。 */
export function normalizeWith<M extends FieldMap>(fields: M, raw: unknown): ValuesOf<M> {
  const source = isRecord(raw) ? raw : {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    const field = fields[key];
    if (field !== undefined) out[key] = field.normalize(source[key]);
  }
  return out as ValuesOf<M>;
}

export type PatchResult<M extends FieldMap> =
  | { readonly ok: true; readonly patch: Partial<ValuesOf<M>> }
  | { readonly ok: false; readonly key: string; readonly reason: 'unknown-key' | 'invalid-value' };

/**
 * 更新の要求を検査する。**項目単位**——載っている項目だけを、その項目の定義で検査して正規化する。
 * 知らない項目・型の合わない値があれば、どれかを黙って捨てずに断る（どの項目が駄目だったかを返す）。
 */
export function parsePatch<M extends FieldMap>(fields: M, raw: unknown): PatchResult<M> {
  if (!isRecord(raw)) return { ok: false, key: '', reason: 'invalid-value' };
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const field = Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : undefined;
    if (field === undefined) return { ok: false, key, reason: 'unknown-key' };
    const value = raw[key];
    if (value === undefined) continue;
    if (!field.accepts(value)) return { ok: false, key, reason: 'invalid-value' };
    patch[key] = field.normalize(value);
  }
  return { ok: true, patch: patch as Partial<ValuesOf<M>> };
}
