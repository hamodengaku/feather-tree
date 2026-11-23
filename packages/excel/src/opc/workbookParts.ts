/*
 * ブックの部品の探し方（OOXML の知識）。**読み取り器（workbook/workbook.ts）と書き換え（write/package.ts・
 * write/merge.ts）がここを共有する。**
 *
 * 以前は「`_rels/.rels` からブック本体の部品を引く」「`<sheet>` の一覧を読む」「共有文字列・書式・テーマの部品を
 * ブックの rels から引き、無ければ既定の場所を見る」を読みと書きで別々に持っていた。読みと書きで部品の
 * 見つけ方がずれると、画面に出したセル（読み取り器が読んだ共有文字列）と書き換えで写すセルが食い違う
 * （例: rels に共有文字列が無く既定の場所にだけあるブックで、書き換え側が共有文字列を見つけられなかった）。
 */

import { parseRels, type Relationship } from './rels.js';
import type { SheetState } from '../model/types.js';
import { XML_EOF, XML_START, XmlScanner } from '../xml/scanner.js';

/** ルートの rels に指定が無いときのブック本体。 */
export const DEFAULT_WORKBOOK_PART = 'xl/workbook.xml';

/** ブックの rels に指定が無いときの既定の場所。 */
const DEFAULT_PARTS = {
  sharedStrings: 'xl/sharedStrings.xml',
  styles: 'xl/styles.xml',
  theme: 'xl/theme/theme1.xml',
} as const;

/** ルートの rels（`_rels/.rels`）からブック本体の部品を引く。無ければ既定の場所。 */
export function workbookPartOf(rootRels: Uint8Array | null): string {
  if (rootRels === null) return DEFAULT_WORKBOOK_PART;
  const office = parseRels(rootRels, '').find((r) => r.type === 'officeDocument' && r.target !== null);
  return office?.target ?? DEFAULT_WORKBOOK_PART;
}

/** その種類の関係の参照先（最初の 1 件）。無ければ null。 */
export function relTargetOf(rels: readonly Relationship[], type: string): string | null {
  return rels.find((r) => r.type === type && r.target !== null)?.target ?? null;
}

/**
 * ブック単位の部品（共有文字列・書式・テーマ）の場所。rels に指定があればそれ、無ければ既定の場所。
 * 共有文字列だけは「既定の場所に実在するとき」に限る（無いブックもあり、無ければ読まない）。
 */
export function bookPartOf(
  rels: readonly Relationship[],
  type: keyof typeof DEFAULT_PARTS,
  has: (path: string) => boolean,
): string | null {
  const target = relTargetOf(rels, type);
  if (target !== null) return target;
  const fallback = DEFAULT_PARTS[type];
  return type === 'sharedStrings' && !has(fallback) ? null : fallback;
}

/** ブック本体の `<sheet>` 1 件。 */
export interface WorkbookSheetEntry {
  readonly name: string;
  readonly sheetId: number;
  readonly state: SheetState;
  /** ブックの rels の Id（`r:id`）。 */
  readonly relId: string;
}

/** ブック本体（workbook.xml）から、シートの一覧と 1904 年起点かを読む。 */
export function parseWorkbookPart(bytes: Uint8Array): { sheets: WorkbookSheetEntry[]; date1904: boolean } {
  const sheets: WorkbookSheetEntry[] = [];
  let date1904 = false;
  const x = new XmlScanner(bytes);
  for (let k = x.next(); k !== XML_EOF; k = x.next()) {
    if (k !== XML_START) continue;
    if (x.nameIs('workbookPr')) {
      date1904 = x.attrBool('date1904', false);
    } else if (x.nameIs('sheet')) {
      const name = x.attr('name');
      const relId = x.attr('id');
      if (name === null || relId === null) continue;
      const state = x.attr('state');
      sheets.push({
        name,
        sheetId: x.attrInt('sheetId', -1),
        state: state === 'hidden' || state === 'veryHidden' ? state : 'visible',
        relId,
      });
    }
  }
  return { sheets, date1904 };
}
