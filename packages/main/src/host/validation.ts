import { isAbsolute } from 'node:path';
import { HandlerError } from '../errors.js';

/**
 * 複数の機能で使う、入力の意味の検査（形は契約のスキーマが見ている）。
 */

/** 制御文字（改行・NUL など）を含むか。正規表現に書くと no-control-regex に掛かるので文字コードで見る。 */
export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * 設定に保存するパスの検証（絶対パスであること）。
 *
 * `null` は「指定なし」なので通す。相対パス・bare 名を弾くのは、この値が
 * そのまま spawn の実行ファイル（gitPath）や ssh の引数（sshKeyPath）になるため。
 * normalizeSettings も同じことを見ているが、あちらは**黙って null に落とす**（起動を止めない）。
 * 設定画面から来た値は、黙って捨てずにここで理由を返す。
 */
export function assertAbsolutePathSetting(label: string, value: string | null | undefined): void {
  if (value === undefined || value === null) return;
  if (hasControlChar(value)) {
    throw new HandlerError({ kind: 'internal', message: label + 'に使えない文字が含まれています。' });
  }
  if (!isAbsolute(value)) {
    throw new HandlerError({
      kind: 'invalid-path',
      message: label + 'は絶対パスで指定してください（例: C:\\Program Files\\Git\\cmd\\git.exe）。',
    });
  }
}

/** 整数に丸めて範囲に収める。数値でなければ min。 */
export function clampIndex(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : min;
}
