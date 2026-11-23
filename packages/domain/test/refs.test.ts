import { describe, expect, it } from 'vitest';
import {
  commitPushTarget,
  localBranchNameOf,
  preferredRemote,
  splitRemoteBranch,
  unambiguousRemote,
  upstreamRemoteOf,
  type BranchLike,
} from '../src/index.js';

const local = (shortName: string, upstream: string | null = null): BranchLike => ({ shortName, isRemote: false, upstream });
const remoteBranch = (shortName: string): BranchLike => ({ shortName, isRemote: true, upstream: null });

describe('リモート名とブランチ名の分け方', () => {
  it('既知のリモート名と突き合わせる', () => {
    expect(splitRemoteBranch('origin/feature/x', ['origin'])).toEqual({ remote: 'origin', branch: 'feature/x' });
  });

  it("リモート名が '/' を含んでいても取り違えない", () => {
    expect(splitRemoteBranch('team/a/main', ['origin', 'team/a'])).toEqual({ remote: 'team/a', branch: 'main' });
  });

  it('当たるリモートが複数あれば長いほうを採る', () => {
    expect(splitRemoteBranch('team/a/main', ['team', 'team/a'])).toEqual({ remote: 'team/a', branch: 'main' });
    expect(splitRemoteBranch('team/b/main', ['team', 'team/a'])).toEqual({ remote: 'team', branch: 'b/main' });
  });

  it('一覧に無いリモートは、最初の / で分ける', () => {
    expect(splitRemoteBranch('gone/topic', ['origin'])).toEqual({ remote: 'gone', branch: 'topic' });
    expect(splitRemoteBranch('origin/main', [])).toEqual({ remote: 'origin', branch: 'main' });
  });

  it('/ が無い・端にあるものは分けられない', () => {
    expect(splitRemoteBranch('main', ['origin'])).toBeNull();
    expect(splitRemoteBranch('/main', ['origin'])).toBeNull();
    expect(splitRemoteBranch('origin/', ['origin'])).toBeNull();
  });

  it('移った先のローカルブランチ名（リモートの行はリモート名を落とす）', () => {
    expect(localBranchNameOf(local('feature/x'), ['origin'])).toBe('feature/x');
    expect(localBranchNameOf(remoteBranch('origin/feature/x'), ['origin'])).toBe('feature/x');
    expect(localBranchNameOf(remoteBranch('team/a/main'), ['team/a'])).toBe('main');
  });

  it('上流の指すリモート名', () => {
    expect(upstreamRemoteOf('origin/main', ['origin'])).toBe('origin');
    expect(upstreamRemoteOf('team/a/main', ['origin', 'team/a'])).toBe('team/a');
    expect(upstreamRemoteOf(null, ['origin'])).toBeNull();
  });
});

describe('既定のリモート', () => {
  it('選ばせる場面では origin を先に、無ければ先頭', () => {
    expect(preferredRemote(['upstream', 'origin'])).toBe('origin');
    expect(preferredRemote(['gh', 'gl'])).toBe('gh');
    expect(preferredRemote([])).toBeNull();
  });

  it('確かめずに送ってよいのは origin か、唯一のリモートだけ', () => {
    expect(unambiguousRemote(['upstream', 'origin'])).toBe('origin');
    expect(unambiguousRemote(['gh'])).toBe('gh');
    expect(unambiguousRemote(['gh', 'gl'])).toBeNull();
    expect(unambiguousRemote([])).toBeNull();
  });
});

describe('コミット&プッシュの行き先', () => {
  it('上流が <remote>/<同名> ならそこへ上流設定なしで送る（#24）', () => {
    expect(commitPushTarget('main', [local('main', 'origin/main')], ['origin'])).toEqual({
      remote: 'origin',
      branch: 'main',
      setUpstream: false,
    });
  });

  it("リモート名に '/' を含んでも既知のリモート名で突き合わせる", () => {
    expect(commitPushTarget('main', [local('main', 'team/a/main')], ['origin', 'team/a'])?.remote).toBe('team/a');
  });

  it('上流が無ければ origin へ上流を張って送る（#25）', () => {
    expect(commitPushTarget('feature', [local('feature')], ['upstream', 'origin'])).toEqual({
      remote: 'origin',
      branch: 'feature',
      setUpstream: true,
    });
  });

  it('上流が無く origin も無ければ、リモートが 1 つのときだけそこへ送る', () => {
    expect(commitPushTarget('feature', [local('feature')], ['gh'])?.remote).toBe('gh');
    expect(commitPushTarget('feature', [local('feature')], ['gh', 'gl'])).toBeNull();
  });

  it('上流の枝名が違う・上流のリモートが一覧に無い・detached は決めない（ダイアログに任せる）', () => {
    expect(commitPushTarget('main', [local('main', 'origin/master')], ['origin'])).toBeNull();
    expect(commitPushTarget('main', [local('main', 'gone/main')], ['origin'])).toBeNull();
    expect(commitPushTarget(null, [local('main', 'origin/main')], ['origin'])).toBeNull();
  });
});
