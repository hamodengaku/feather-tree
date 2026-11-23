import { toMappedError } from '@feathertree/core';
import { HandlerError } from '@feathertree/base-electron';
import type { FtErrorDto } from '@feathertree/ipc';

/**
 * ハンドラが投げたものを、renderer へ返すエラーに写す（窓口の `mapError`）。
 *
 * - `HandlerError` は意図して返すエラーなので、運んできた中身をそのまま返す
 * - それ以外は core の写像（`toMappedError`）に任せる。git の失敗も、意味を持ったエラー
 *   （表示が古い・パスがリポジトリの外、など）も、**型で**見分けて種別と文言に写すのは core の役目
 *
 * 「IPC 越しに例外を投げない」仕組み自体は、契約の窓口（base-contract の dispatcher）にある。
 */
export function toErrorDto(err: unknown): FtErrorDto {
  if (err instanceof HandlerError) return (err as HandlerError<FtErrorDto>).dto;
  const mapped = toMappedError(err);
  return {
    kind: mapped.kind,
    message: mapped.message,
    ...(mapped.detail === undefined ? {} : { detail: mapped.detail }),
    ...(mapped.exitCode === undefined ? {} : { exitCode: mapped.exitCode }),
  };
}

export { HandlerError };
