// 性能計測テストを実行する（`npm run test:perf` / `test:unity-perf` / `test:excel-perf`）。
//
// 使い方:
//   node scripts/test-perf.mjs <git|unity|excel> [規模]
//
// 規模は環境変数で各テストへ渡す。**自プロセスの子に渡すだけ**なので、システムの環境変数は変更しない。
// 以前は 3 本のスクリプトに分かれていたが、違いは下の表の 4 項目だけだった（docs/08-refactor-plan.md R0）。
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const KINDS = {
  // 巨大リポジトリ（ファイル数）
  git: { env: 'FT_PERF_FILES', size: '2000', test: 'packages/git/test/performance.test.ts', gc: false },
  // Unity の巨大シーンのパース（MB）。Phase 12 M1 の受け入れ条件
  unity: { env: 'FT_UNITY_PERF_MB', size: '50', test: 'packages/unity/test/performance.test.ts', gc: true },
  // Excel 差分（行数）。Phase 13 M1 の受け入れ条件。決定 33
  excel: { env: 'FT_EXCEL_PERF_ROWS', size: '30000', test: 'packages/core/test/excelPerformance.test.ts', gc: true },
};

const LF = String.fromCharCode(10);
const kind = KINDS[process.argv[2] ?? ''];
if (kind === undefined) {
  process.stderr.write('使い方: node scripts/test-perf.mjs <git|unity|excel> [規模]' + LF);
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
const result = spawnSync(
  process.execPath,
  [...(kind.gc ? ['--expose-gc'] : []), resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', kind.test],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, [kind.env]: process.argv[3] ?? kind.size },
  },
);
process.exit(result.status ?? 1);
