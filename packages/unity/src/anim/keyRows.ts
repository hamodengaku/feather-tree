/*
 * 選んだキー 1 つを「変数 / 変更前 / 変更後」の表にする（決定 32 の 2026-11-26 追記）。
 *
 * 表の規則は Prefab のプロパティ表と同じ（`props/rows.ts` の `mergeProps`）。
 * キーの中身（value・inSlope・outSlope・重み）は、**ここで初めて**開き直す（`clip.ts` は行の範囲しか持たない）。
 */

import type { UnityFile } from '../model/types.js';
import { parseSequenceItem } from '../parse/document.js';
import type { FlatProperty } from '../props/flat.js';
import { flattenValueAt, mergeProps, type PropertyRow } from '../props/rows.js';
import type { AnimKey } from './clip.js';

export function keyRows(
  oldFile: UnityFile | null,
  oldKey: AnimKey | null,
  newFile: UnityFile | null,
  newKey: AnimKey | null,
): readonly PropertyRow[] {
  return mergeProps(flattenKey(oldFile, oldKey), flattenKey(newFile, newKey));
}

function flattenKey(file: UnityFile | null, key: AnimKey | null): readonly FlatProperty[] {
  if (file === null || key === null) return [];
  const value = parseSequenceItem(file, key.startLine, key.indent, key.endLine);
  if (value === null) return [];
  return flattenValueAt(file, value);
}
