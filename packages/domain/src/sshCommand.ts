/**
 * 設定した SSH 秘密鍵を git に伝えるための `GIT_SSH_COMMAND` の**形**（決定 13 の追記）。
 *
 * **ここが引用規則の唯一の正本。** git は `GIT_SSH_COMMAND` を
 * *シェルのコマンド文字列として解釈する*（Git for Windows は同梱の sh を通す）ので、
 * パスをそのまま埋めると空白で引数が割れる。
 *
 * - **POSIX のシングルクォート**で囲む。ダブルクォートは中の `$` とバッククォートが展開される
 * - 値の中の `'` は `'\''`（閉じる → エスケープした `'` → 開き直す）に置換する
 * - **`\` は `/` に変換する。** sh は `\` をエスケープとして食うため
 *   （`C:\Users\me` が `C:Usersme` になる）。git は Windows でも `/` 区切りを受け付ける
 * - **ssh 自身も、同じ規則で引用する。** bare 名を渡すと実行時の PATH 次第で
 *   どの ssh が動くか変わる（診断 1-A / 1-B。解決は core の sshLocator が行う）
 *
 * `-o IdentitiesOnly=yes` を付けるのは、ssh-agent に鍵が多数載っている環境で
 * ssh が順に試して `Too many authentication failures` になるのを避けるため。
 * 「この鍵を使う」と指定した以上、それだけを試すのが期待動作（決定 13 の追記）。
 *
 * main（実際に git へ渡す値）と renderer（設定画面の「何が渡るか」の表示）が**同じこの関数**を使う。
 * 以前は renderer が組み立てを写していた（docs/08-refactor-plan.md 2 章 D）。
 * 絶対パスかどうかの検査は OS の規則に依るので、ここでは行わない（core の `buildSshCommand` が先に見る）。
 */

/** パスを、POSIX シェルで 1 語に戻るシングルクォート表記にする。空・制御文字入りなら null。 */
export function quoteForShell(path: string | null): string | null {
  if (path === null || path.length === 0) return null;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const posix = path.split('\\').join('/');
  return "'" + posix.split("'").join("'\\''") + "'";
}

/**
 * ssh と鍵のパスから、`GIT_SSH_COMMAND` に入れる文字列を作る。
 * どちらかが無い・引用できないなら null（＝何も注入しない）。
 */
export function formatSshCommand(sshPath: string | null, keyPath: string | null): string | null {
  const ssh = quoteForShell(sshPath);
  const key = quoteForShell(keyPath);
  if (ssh === null || key === null) return null;
  return ssh + ' -i ' + key + ' -o IdentitiesOnly=yes';
}
