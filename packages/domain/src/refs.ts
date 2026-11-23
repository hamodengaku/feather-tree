/*
 * ブランチ名とリモート名の規則（docs/08-refactor-plan.md 4.6）。
 *
 * 「`origin/feature/x` のどこまでがリモート名か」「上流が無いブランチをどこへ送るか」は、
 * プッシュのダイアログ・コミット&プッシュ・ブランチペイン・main のブランチ切替がそれぞれ決める必要がある。
 * 以前は各所が別々に書いていて、**最初の `/` で切る実装と、既知のリモート名と突き合わせる実装が混ざっていた**
 * （リモート名は `/` を含められるので、前者は `team/a/main` を取り違える）。規則はここ 1 か所に置く。
 */

/** ブランチのうち、ここで使う分だけの形（契約の BranchDto が満たす）。 */
export interface BranchLike {
  readonly shortName: string;
  readonly isRemote: boolean;
  readonly upstream: string | null;
}

export interface RemoteBranchName {
  readonly remote: string;
  readonly branch: string;
}

/**
 * `<remote>/<branch>` の形の名前を、リモート名とブランチ名に分ける。
 *
 * **既知のリモート名と突き合わせる。** 当たるものが複数あれば長いほうを採る（`team` と `team/a` の両方が
 * あるとき、`team/a/main` は `team/a` の `main`）。どれにも当たらなければ、最初の `/` で分ける
 * ——リモートの一覧をまだ読んでいないときや、消したリモートの追跡ブランチが残っているときのため。
 * `/` が無い・端にあるなら null。
 */
export function splitRemoteBranch(name: string, remotes: readonly string[]): RemoteBranchName | null {
  let best: string | null = null;
  for (const remote of remotes) {
    if (remote.length === 0 || name.length <= remote.length + 1) continue;
    if (!name.startsWith(remote + '/')) continue;
    if (best === null || remote.length > best.length) best = remote;
  }
  if (best !== null) return { remote: best, branch: name.slice(best.length + 1) };

  const slash = name.indexOf('/');
  if (slash <= 0 || slash === name.length - 1) return null;
  return { remote: name.slice(0, slash), branch: name.slice(slash + 1) };
}

/**
 * その行へ移ったときに居ることになるローカルブランチ名。
 *
 * リモートの行は、git が `switch --track` で付ける名前と同じ決め方（リモート名を落とす）。
 * 既にそこに居るかどうかの判定と、取り出すのか既存の枝へ移るだけなのかの判定に使う。
 */
export function localBranchNameOf(branch: Pick<BranchLike, 'shortName' | 'isRemote'>, remotes: readonly string[]): string {
  if (!branch.isRemote) return branch.shortName;
  return splitRemoteBranch(branch.shortName, remotes)?.branch ?? branch.shortName;
}

/** 上流（`origin/main` など）が指しているリモート名。上流が無い・形が読めないなら null。 */
export function upstreamRemoteOf(upstream: string | null, remotes: readonly string[]): string | null {
  if (upstream === null) return null;
  return splitRemoteBranch(upstream, remotes)?.remote ?? null;
}

/**
 * 利用者に選ばせる場面での既定のリモート。origin があれば origin、無ければ先頭。リモートが無ければ null。
 * 選び直せる場面（プッシュのダイアログ）用で、確かめずに送ってよいかどうかは `unambiguousRemote` で見る。
 */
export function preferredRemote(remotes: readonly string[]): string | null {
  if (remotes.includes('origin')) return 'origin';
  return remotes[0] ?? null;
}

/**
 * 確かめずに送ってよいリモート。origin があれば origin、無ければ**リモートが 1 つのときだけ**そのリモート。
 * 2 つ以上あって origin が無いなら、どれに送るかは利用者が決める（null）。
 */
export function unambiguousRemote(remotes: readonly string[]): string | null {
  if (remotes.includes('origin')) return 'origin';
  return remotes.length === 1 ? (remotes[0] ?? null) : null;
}

export interface PushTarget {
  readonly remote: string;
  readonly branch: string;
  /** 真なら対応表 #25（上流を張りながらプッシュ）。 */
  readonly setUpstream: boolean;
}

/**
 * 「コミット&プッシュ」の行き先を、ダイアログを出さずに決められるなら決める。
 *
 * - 上流が `<remote>/<同名>` ならそこへ（#24）
 * - 上流が無ければ、確かめずに送ってよいリモート（`unambiguousRemote`）へ上流を張って送る（#25）
 * - それ以外（detached、上流の枝名が違う、リモートが決められない）は null。
 *   呼び出し側はプッシュのダイアログを開いて利用者に選ばせる
 */
export function commitPushTarget(
  current: string | null,
  branches: readonly BranchLike[],
  remotes: readonly string[],
): PushTarget | null {
  if (current === null) return null;
  const local = branches.find((b) => !b.isRemote && b.shortName === current);
  const upstream = local?.upstream ?? null;

  if (upstream !== null) {
    const split = splitRemoteBranch(upstream, remotes);
    // 上流の枝名が今のブランチと違う・上流のリモートが一覧に無いなら、黙って決めない
    if (split === null || split.branch !== current || !remotes.includes(split.remote)) return null;
    return { remote: split.remote, branch: current, setUpstream: false };
  }

  const remote = unambiguousRemote(remotes);
  return remote === null ? null : { remote, branch: current, setUpstream: true };
}
