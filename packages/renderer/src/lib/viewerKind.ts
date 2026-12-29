import { isUnityPath } from '@feathertree/domain';
import { isOpenableExcelPath } from './excelPath.js';

/** 行の差分のほかに、専用の画面でも見られるファイルの種類（決定 38）。 */
export type ViewerKind = 'unity' | 'excel';

/** そのファイルを見られる専用の画面。無ければ null（切り替えを出さない）。 */
export function viewerKindOf(path: string): ViewerKind | null {
  if (isUnityPath(path)) return 'unity';
  return isOpenableExcelPath(path) ? 'excel' : null;
}
