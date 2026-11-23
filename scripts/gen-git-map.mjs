// git コマンドの対応表を、git 層の記述子から作る（docs/08-refactor-plan.md 4.8、6 章の論点 10）。
//
// 記述子（packages/git/src/commands/*.ts の gitCommand(...)）が対応表の行を持つので、表はそこから作る。
// 表に無い git 呼び出しは書けず、記述子を足せば表にも行が増える。理由や実測の記録は手書きのまま残す。
//
// docs/02-git-command-map.md の `<!-- git-map:begin -->` と `<!-- git-map:end -->` の間を置き換える。
// 印が無ければ（または docs/ が無い環境では）ファイルには触れず、表を標準出力に出すだけにする。
//
// git 層は TypeScript なので、Vite の ssrLoadModule で読む（ビルドを挟まない）。
// Vite のキャッシュは .cache/ の下に置く（リポジトリの外に書かない。CLAUDE.md 規約 2）。
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'vite';

const root = resolve(import.meta.dirname, '..');
const DOC = resolve(root, 'docs', '02-git-command-map.md');
const BEGIN = '<!-- git-map:begin -->';
const END = '<!-- git-map:end -->';

/** 記述子の一覧を読む。 */
async function loadRows() {
  const server = await createServer({
    root,
    configFile: false,
    cacheDir: resolve(root, '.cache', 'vite-gen-git-map'),
    logLevel: 'error',
    server: { middlewareMode: true },
    appType: 'custom',
  });
  try {
    const git = await server.ssrLoadModule(resolve(root, 'packages', 'git', 'src', 'index.ts'));
    return git.listGitMapRows();
  } finally {
    await server.close();
  }
}

/** 表の 1 行。セルの中の改行は表を壊すので空白にする（`|` は記述子の側で `\|` と書いてある）。 */
function cell(text) {
  return String(text).replace(/\r?\n/g, ' ');
}

function renderTable(rows) {
  const lines = ['| # | ユーザー操作 | 実行コマンド | プロセス数 | 確認 |', '|---|-------------|------------|-----------|------|'];
  for (const row of rows) {
    // 記述子は「要」「要（`-D` 時）」のように条件まで持つ。先頭の「要」だけを強調する
    const confirm = row.confirm === undefined ? '-' : cell(row.confirm).replace(/^要/, '**要**');
    lines.push(`| ${row.id} | ${cell(row.title)} | ${cell(row.command)} | 1 | ${confirm} |`);
  }
  return lines.join('\n');
}

const table = renderTable(await loadRows());

let doc = null;
try {
  doc = await readFile(DOC, 'utf8');
} catch {
  // docs/ が無い環境（配布物の展開先など）。表を出すだけにする
}

const begin = doc === null ? -1 : doc.indexOf(BEGIN);
const end = doc === null ? -1 : doc.indexOf(END);
if (doc === null || begin === -1 || end === -1 || end < begin) {
  process.stdout.write(table + '\n');
  if (doc !== null) process.stderr.write(`[gen-git-map] ${BEGIN} / ${END} が無いので、ファイルは変えずに表だけを出しました\n`);
} else {
  // 改行は文書のものに合わせる（CRLF の文書に LF を混ぜない）
  const eol = doc.includes('\r\n') ? '\r\n' : '\n';
  const next = doc.slice(0, begin + BEGIN.length) + eol + table.split('\n').join(eol) + eol + doc.slice(end);
  if (next === doc) {
    process.stdout.write('[gen-git-map] 変更なし\n');
  } else {
    await writeFile(DOC, next, 'utf8');
    process.stdout.write('[gen-git-map] docs/02-git-command-map.md の対応表を更新しました\n');
  }
}
