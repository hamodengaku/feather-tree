import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * JSON ファイルの読み書き（設定の保存の下回り）。
 *
 * 土台としての約束:
 *   - 未作成・読めない・壊れた JSON は、どれも「無い」として扱う（起動を止めない）
 *   - 書き込みは一時ファイル経由で差し替える（途中で壊れたファイルを残さない）
 */

/** 読めなければ undefined。 */
export async function readJsonFile(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await rename(tmp, filePath);
}
