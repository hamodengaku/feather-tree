/**
 * git の出力（英語の定型文）から失敗の理由を読み取る（docs/08-refactor-plan.md 4.8）。
 *
 * **git の文面を照合するのはこのファイルだけ。** 以前は core のエラーの文言の表・クローンのヒント・
 * git 層の個別の判定（未マージのブランチ・コミットが無い・その版に無い）が、それぞれ自分の正規表現を
 * 持っていた。文面が変わったとき（git の版・翻訳）に直す所が散らばるので、ここに集める。
 * 利用者に見せる日本語・ヒントは core が「理由 → 文言」の表で持つ。
 *
 * **照合は英語の原文が前提。** 翻訳の入った git でも原文が出るよう、実行時の環境で
 * `LC_MESSAGES=C` / `LANGUAGE=en` を固定している（gitEnvironment.ts）。
 *
 * 理由は細かく分けてある。core の 2 つの表（エラーの文言・クローンのヒント）が同じ語を
 * 少しずつ違う範囲で見ているため、どちらの判定も以前の正規表現と 1 文字も変えずに組み直せるよう、
 * 表ごとに違う範囲は別の理由にした（例: `Permission denied (publickey)` と `Permission denied (publickey`）。
 */

const PATTERNS = {
  /* ---- 認証 */
  /** https で利用者名を聞かれたが答えられない（GIT_TERMINAL_PROMPT=0）。 */
  'auth-no-username': /could not read Username/i,
  'auth-no-password': /could not read Password/i,
  'auth-failed': /Authentication failed/i,
  'auth-fatal': /fatal: Authentication/i,
  'http-basic-denied': /HTTP Basic: Access denied/i,
  /** 公開鍵だけを受け付けるサーバーに断られた（`Permission denied (publickey).`）。 */
  'ssh-publickey-only-denied': /Permission denied \(publickey\)/i,
  /** 公開鍵を含む方式で断られた（`Permission denied (publickey,password).` も含む）。 */
  'ssh-publickey-denied': /Permission denied \(publickey/i,
  'ssh-host-key': /Host key verification failed/i,
  'ssh-port': /connect to host .* port \d+: (Connection timed out|Connection refused|Network is unreachable)/i,
  'ssh-legacy': /no matching (host key type|key exchange method|cipher)/i,
  'ssh-closed': /kex_exchange_identification|Connection closed by remote host|Connection reset by peer/i,
  'ssh-permissions': /Bad owner or permissions on/i,

  /* ---- 通信・接続先 */
  /** `Could not resolve hostname`（ssh）も含む。 */
  'host-unresolved': /Could not resolve host/i,
  'hostname-unresolved': /Could not resolve hostname/i,
  'repository-not-found': /Repository not found/i,
  'not-a-git-remote': /does not appear to be a git repository/i,
  'project-not-found': /The project you were looking for could not be found/i,
  'http-404': /HTTP code 404|returned error: 404/i,
  'https-certificate': /SSL certificate problem|unable to get local issuer certificate|self[- ]signed certificate/i,
  'proxy': /Proxy CONNECT aborted|Received HTTP code 407|proxy/i,
  'network': /RPC failed|early EOF|remote end hung up|curl \d*\s*(18|28|56|92)|HTTP\/2 stream|Operation timed out|transfer closed with outstanding read data|unexpected disconnect|index-pack failed/i,
  'push-rejected': /non-fast-forward|rejected.*fetch first|Updates were rejected/i,

  /* ---- 作業ツリー・index */
  'local-changes-overwritten':
    /Your local changes to the following files would be overwritten|Please commit your changes or stash them/i,
  'index-locked': /index\.lock|Unable to create .*\.lock/i,
  'pathspec-no-match': /pathspec .* did not match/i,
  'not-a-repository': /not a git repository/i,
  'destination-exists': /destination path .* already exists and is not an empty directory/i,
  'filename-too-long': /Filename too long/i,
  /** クローンで履歴は取れたが、ファイルの書き出しに失敗した。 */
  'checkout-failed-after-clone': /Clone succeeded, but checkout failed/i,
  'invalid-path': /invalid path/i,
  'disk': /No space left|not enough space|unable to create file|unable to unlink|Permission denied(?! \()|could not create work tree dir|Invalid argument/i,

  /* ---- マージ・stash・ブランチ */
  'conflict': /CONFLICT|Automatic merge failed|needs merge/i,
  'no-merge-to-abort': /MERGE_HEAD missing|There is no merge to abort/i,
  'stash-untracked-exists': /already exists, no checkout|could not restore untracked files from stash/i,
  'no-initial-commit': /You do not have the initial commit yet/i,
  'stash-not-found': /is not a stash reference|stash@\{[0-9]+\} is not a valid reference|log for .stash. only has/i,
  'branch-exists': /a branch named .* already exists/i,
  'invalid-ref': /not a valid (branch|ref|object) name|invalid reference|is not a commit/i,
  /** `branch -d` が未マージを理由に断った（#16）。 */
  'branch-not-fully-merged': /not fully merged/,

  /* ---- 履歴・blob（「無い」を失敗にしない判定） */
  /** コミットが 1 つも無いリポジトリの log（#20 / #50）。 */
  'no-commits-yet': /does not have any commits yet/,
  'unknown-revision': /unknown revision/,
  /**
   * #48 の「その版にそのパスが無い」。git のメッセージは版によって揺れるので語を 1 つに絞らず複数見る
   * （取りこぼしても GitCommandError になるだけで、誤って成功にはしない）。
   */
  'blob-path-missing':
    /does not exist|exists on disk, but not in|unknown revision|path |invalid object name|not a valid object name/i,
  /**
   * #49 の「HEAD にそのパスが無い」。`blob-path-missing` より狭い。smudge（git-lfs）の失敗の文面は
   * `<path>: smudge filter lfs failed` のようにパスを含むので、`path ` のような広い語で拾うと
   * 「LFS の実体が取れない」を「HEAD に無い（新規ファイル）」と取り違えて黙ってしまう。
   */
  'head-path-missing': /does not exist in|exists on disk, but not in|not a valid object name|invalid object name/i,
  /**
   * #49 の index の段（`:<n>:<path>`）が無い（決定 34）。削除との衝突・片側だけで追加したファイルでは
   * 未マージでも段が 1 つ欠ける（`is in the index, but not at stage <n>`）。
   */
  'stage-path-missing': /but not at stage|neither on disk nor in the index|exists on disk, but not in the index/i,
  /**
   * フィルタの失敗の定型文（`<path>: smudge filter <name> failed`）。#49 では「無い」より先に見る。
   * パスに filter という語が入っていても誤らないよう、語の有無ではなく定型文で見る。
   */
  'filter-failed': /smudge filter [^ ]+ failed|clean filter [^ ]+ failed|external filter .* failed/i,

  /* ---- Git LFS */
  'lfs-smudge-failed': /smudge filter lfs failed/i,
  'git-lfs-not-found': /git-lfs.*not found/i,
  'lfs-external-filter-failed': /external filter .*lfs.* failed/i,
  'lfs-external-filter': /external filter .*lfs/i,
  'lfs-batch-response': /batch response/i,
  'lfs-message': /LFS: /i,
  'git-lfs-error': /git-lfs.*(failed|error)/i,
  'lfs-quota': /over (its )?(data )?quota|exceeded .*(storage|bandwidth)/i,
  /**
   * Excel 差分（#49）で片側を「LFS の失敗」として見せるかの判定。上の LFS の理由より広い
   * （フィルタ・プロセスの起動の失敗やダウンロードの失敗も含む）。
   */
  'filter-or-lfs-trouble': /smudge filter|git-lfs|external filter|filter-process|Error downloading object/i,
} as const satisfies Record<string, RegExp>;

/** 失敗の理由。 */
export type GitFailureReason = keyof typeof PATTERNS;

const ENTRIES = Object.entries(PATTERNS) as [GitFailureReason, RegExp][];

/** 1 つの文面に当てはまる理由を、上の表の順に返す。 */
export function classifyGitText(text: string): GitFailureReason[] {
  if (text.length === 0) return [];
  return ENTRIES.filter(([, pattern]) => pattern.test(text)).map(([reason]) => reason);
}

/**
 * stderr と stdout に当てはまる理由を返す（stderr の理由が先、重複は除く）。
 *
 * stdout も見るのは、`merge` / `pull` の競合の説明が stdout にしか出ないため
 * （`CONFLICT (content): ...`。docs/02-git-command-map.md エラーマッピング）。
 * どちらの文面で当たったかが要る呼び出し側（core のエラーの文言）は `classifyGitText` を使う。
 */
export function classifyGitFailure(stderr: string, stdout = ''): GitFailureReason[] {
  return [...new Set([...classifyGitText(stderr), ...classifyGitText(stdout)])];
}
