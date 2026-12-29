import type { CommitRevision } from '@feathertree/git';

/** コミットの中の 1 ファイルを、親と比べて見るときの指定（決定 38）。 */
export interface CommitFileSource {
  readonly oid: string;
  /** 名前を変えたファイルの、元のパス。変えていなければ null。 */
  readonly origPath: string | null;
}

/** 比べる 2 つの版。親が無い・その版にパスが無いときは、読む側が「無い」として扱う。 */
export function commitSides(
  commit: CommitFileSource,
  path: string,
): Record<'old' | 'new', { readonly revision: CommitRevision; readonly path: string }> {
  return {
    old: { revision: { oid: commit.oid, parent: true }, path: commit.origPath ?? path },
    new: { revision: { oid: commit.oid, parent: false }, path },
  };
}
