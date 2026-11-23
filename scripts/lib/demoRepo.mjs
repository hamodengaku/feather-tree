// 手動検証用の使い捨てリポジトリを作る共通部品（make-*-repo.mjs が使う）。
//
// ここで実行する git は「本リポジトリのソース管理」ではなく、検証用フィクスチャの作成
// （CLAUDE.md 規約 1 の例外）。**作成先は .tmp/ 配下に限定する**——名前しか受け取らないのはそのため。
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const GIT = process.env['FT_TEST_GIT'] ?? 'git';

/**
 * `.tmp/<name>` を空にして `git init` し、利用者の設定に左右されない最小の設定を書く。
 *
 * 同期版の rm は使わない（CLAUDE.md「この環境の癖」1）。
 *
 * @param {string} name `.tmp/` 直下のフォルダ名（区切りを含めない）
 */
export async function createDemoRepo(name) {
  if (name.length === 0 || /[\\/]/.test(name) || name === '.' || name === '..') {
    throw new Error(`フォルダ名が不正です: ${name}`);
  }
  const dir = join(ROOT, '.tmp', name);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await mkdir(dir, { recursive: true });

  /** 終了コードを返す（衝突するマージのように、失敗が正しい場面で使う）。 */
  const tryGit = (...args) => spawnSync(GIT, args, { cwd: dir, stdio: 'ignore', windowsHide: true }).status;
  /** 失敗したら投げる。 */
  const git = (...args) => {
    if (tryGit(...args) !== 0) throw new Error(`git ${args.join(' ')} が失敗しました`);
  };
  /** 文字列（UTF-8）を書く。親フォルダは作る。 */
  const write = async (rel, text) => {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  };
  /** 外のファイルを写す（Excel のブックなど）。 */
  const copy = async (source, rel) => {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  };

  git('init', '--initial-branch=main');
  git('config', 'user.name', 'FeatherTree Demo');
  git('config', 'user.email', 'demo@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');

  return { dir, git, tryGit, write, copy };
}

/**
 * 共通祖先をコミット → topic で相手側をコミット → main で自分側をコミット → main へ topic をマージ、の順に進める。
 * 最後のマージは衝突するのが正しいので、終了コードをそのまま返す（0 なら衝突しなかった）。
 *
 * @param {{ git: (...args: string[]) => void, tryGit: (...args: string[]) => number | null }} repo
 * @param {{ base: () => Promise<void>, theirs: () => Promise<void>, ours: () => Promise<void> }} put 各版を作業ツリーへ置く関数
 * @returns {Promise<number | null>} マージの終了コード
 */
export async function commitConflict(repo, put) {
  await put.base();
  repo.git('add', '-A');
  repo.git('commit', '-m', '共通祖先');

  repo.git('switch', '-c', 'topic');
  await put.theirs();
  repo.git('commit', '-am', '相手側の編集');

  repo.git('switch', 'main');
  await put.ours();
  repo.git('commit', '-am', '自分側の編集');

  return repo.tryGit('merge', 'topic');
}
