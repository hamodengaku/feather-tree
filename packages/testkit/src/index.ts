// テスト支援（docs/08-refactor-plan.md R0）。配布物には入らない。
//
// 入口は 3 つある。
//   - `@feathertree/testkit`       … 使い捨てリポジトリと待ち合わせ。Node を使う
//   - `@feathertree/testkit/xlsx`  … xlsx / zip のビルダ。Node を使わない
//   - `@feathertree/testkit/async` … 待ち合わせだけ。Node を使わない
//     （excel / renderer の tsconfig は Node の型を入れていないので、下の 2 つだけを読めるようにしてある）

import { deflateRawSync } from 'node:zlib';
import { buildXlsx, type BookSpec } from './xlsxBuilder.js';

export {
  GIT_PATH,
  commitAll,
  createRepo,
  removeDir,
  runGit,
  tempDirFor,
} from './gitRepo.js';
export type { CreateRepoOptions, TestGitContext, TestRepo } from './gitRepo.js';

export { deferred, flush, loggedArgs, logLabel, waitUntil } from './async.js';
export type { CommandLogEntryLike, CommandLogLike, Deferred } from './async.js';

/**
 * 本物の deflate で圧縮したブックを作る（Node の zlib）。
 * 実 git を通す層（core・main）のテスト用。excel 層のテストは `@feathertree/testkit/xlsx` の
 * `buildXlsx` を、恒等写像の偽 inflater と組で使う。
 */
export function deflatedXlsx(spec: BookSpec): Uint8Array {
  return buildXlsx(spec, { deflate: (data) => deflateRawSync(data) });
}
