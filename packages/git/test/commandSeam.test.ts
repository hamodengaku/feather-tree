import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  READ_PREFIX,
  WRITE_PREFIX,
  gitCommand,
  listGitMapRows,
  type GitContext,
  type GitObserver,
} from '../src/index.js';
import { REF_LIST_TIMEOUT_MS, REV_PARSE_TIMEOUT_MS } from '../src/execution/spawnGit.js';

const SRC_DIR = resolve(import.meta.dirname, '../src');
const COMMANDS_DIR = resolve(SRC_DIR, 'commands');

/** src 以下の .ts を相対パスつきで読む。 */
function readSources(dir: string): { name: string; text: string }[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({
      name: relative(SRC_DIR, resolve(dir, f)).split(String.fromCharCode(92)).join('/'),
      text: readFileSync(resolve(dir, f), 'utf8'),
    }));
}

/**
 * git の実行の口が 1 つに寄っていることを機械的に検出する（docs/08-refactor-plan.md 4.8）。
 *
 * 文脈（GitContext）に項目が増えたとき、**足し忘れた実装だけが静かに古い挙動のまま**になる。
 * 実際に `GIT_SSH_COMMAND` を通すために `env` を足したときがそれで、22 箇所のうち
 * 1 つでも直書きが残っていると「その操作でだけ鍵が効かない」という追いにくい壊れ方をする。
 * 今は GitCommand を作るのは記述子の invoke だけで、観測（実行ログ）もそこから載る。
 *
 * completeness.test.ts / layers.test.ts と同じ「静的な取りこぼし検出」の仲間。
 */
describe('GitCommand の組み立て口', () => {
  const commands = readSources(COMMANDS_DIR);

  it('検査対象のコマンド実装が揃っている（検出漏れした状態で緑にならないこと）', () => {
    expect(commands.length).toBeGreaterThanOrEqual(10);
  });

  it('commands/ は GitCommand を直接組み立てない（記述子の invoke を通す）', () => {
    const violations: string[] = [];
    for (const { name, text } of commands) {
      // context.ts は GitContext の宣言そのもの
      if (name === 'commands/context.ts') continue;
      for (const line of text.split('\n')) {
        if (line.includes('gitPath:')) violations.push(`${name}: ${line.trim()}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('commands/ は前置オプションを自分で選ばない（記述子の kind が決める）', () => {
    const violations = commands
      .filter(({ text }) => /READ_PREFIX|WRITE_PREFIX/.test(text))
      .map(({ name }) => name);
    expect(violations).toEqual([]);
  });

  it('spawn を呼ぶのは実行器（spawnGit.ts）とプロセスの停止（killTree.ts）だけ', () => {
    const callers = readSources(SRC_DIR)
      .filter(({ text }) => /\bspawn(Sync)?\(/.test(text))
      .map(({ name }) => name)
      .sort();
    expect(callers).toEqual(['execution/killTree.ts', 'execution/spawnGit.ts']);
  });
});

describe('対応表の行', () => {
  const rows = listGitMapRows();

  it('番号に重複が無い', () => {
    const ids = rows.map((row) => row.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('どの行もユーザー操作と実行コマンドを持つ', () => {
    expect(rows.filter((row) => row.title.trim() === '' || row.command.trim() === '').map((r) => r.id)).toEqual([]);
  });

  it('廃止・未実装の番号は載らない（#8 は廃止、#13 / #15 / #17 / #26 は未実装）', () => {
    const ids = new Set(rows.map((row) => row.id));
    expect([8, 13, 15, 17, 26].filter((id) => ids.has(id))).toEqual([]);
    // 表に行が無かった #50 は載る
    expect(ids.has(50)).toBe(true);
  });
});

describe('descriptor.invoke の合成', () => {
  // 検査用の記述子も一覧に載る（テストのファイルごとにモジュールは分かれるので、他の検査には混ざらない）。
  // 実在の番号と取り違えないよう 900 番台にする
  const READ = gitCommand({
    rows: [{ id: 901, title: '検査用（読み取り）', command: '`status`' }],
    kind: 'read',
    activity: 'view',
    timeout: 'refs',
    args: (path: string) => ['status', '--', path],
    label: (path: string) => ['status', path],
  });
  const WRITE = gitCommand({
    rows: [{ id: 902, title: '検査用（書き込み）', command: '`push`' }],
    kind: 'write',
    timeout: 'none',
    args: () => ['push'],
  });
  const BARE = gitCommand({
    rows: [{ id: 903, title: '検査用（前置なし）', command: '`--version`' }],
    kind: 'read',
    timeout: 'quick',
    prefix: [],
    args: () => ['--version'],
  });

  const ctx = (extra: Partial<GitContext> = {}): GitContext => ({
    gitPath: 'C:/git/git.exe',
    cwd: 'C:/repo',
    tempDir: 'C:/tmp',
    ...extra,
  });

  it('kind で前置オプションが決まり、引数の後ろに続く', () => {
    expect(READ.invoke(ctx(), ['a.txt']).args).toEqual([...READ_PREFIX, 'status', '--', 'a.txt']);
    expect(WRITE.invoke(ctx(), []).args).toEqual([...WRITE_PREFIX, 'push']);
  });

  it('prefix を指定すれば前置を差し替えられる', () => {
    expect(BARE.invoke(ctx(), []).args).toEqual(['--version']);
  });

  it('タイムアウトの区分が timeoutMs に載る。none なら載らない', () => {
    expect(READ.invoke(ctx(), ['a']).timeoutMs).toBe(REF_LIST_TIMEOUT_MS);
    expect(BARE.invoke(ctx(), []).timeoutMs).toBe(REV_PARSE_TIMEOUT_MS);
    expect('timeoutMs' in WRITE.invoke(ctx(), [])).toBe(false);
  });

  it('meta に番号・kind・activity・見出しが載る（見出しの既定は先頭の 1 語）', () => {
    expect(READ.invoke(ctx(), ['a.txt']).meta).toEqual({ id: 901, kind: 'read', activity: 'view', label: ['status', 'a.txt'] });
    expect(WRITE.invoke(ctx(), []).meta).toEqual({ id: 902, kind: 'write', activity: 'state', label: ['push'] });
  });

  it('文脈に env が無ければ env を付けない', () => {
    const cmd = WRITE.invoke(ctx(), []);
    expect('env' in cmd).toBe(false);
    expect(cmd.gitPath).toBe('C:/git/git.exe');
    expect(cmd.cwd).toBe('C:/repo');
  });

  it('文脈の env をそのまま載せる', () => {
    const cmd = WRITE.invoke(ctx({ env: { GIT_SSH_COMMAND: "ssh -i 'k'" } }), []);
    expect(cmd.env).toEqual({ GIT_SSH_COMMAND: "ssh -i 'k'" });
  });

  it('コマンド固有の env と混ぜる（両方が載る）', () => {
    const cmd = WRITE.invoke(ctx({ env: { GIT_SSH_COMMAND: "ssh -i 'k'" } }), [], {
      env: { GIT_LFS_SKIP_SMUDGE: '1' },
    });
    expect(cmd.env).toEqual({ GIT_SSH_COMMAND: "ssh -i 'k'", GIT_LFS_SKIP_SMUDGE: '1' });
  });

  it('同じキーならコマンド固有の方が勝つ', () => {
    const cmd = WRITE.invoke(ctx({ env: { GIT_LFS_SKIP_SMUDGE: '0' } }), [], {
      env: { GIT_LFS_SKIP_SMUDGE: '1' },
    });
    expect(cmd.env).toEqual({ GIT_LFS_SKIP_SMUDGE: '1' });
  });

  it('文脈の観測の口を載せる。無ければ載せない', () => {
    const observe: GitObserver = () => undefined;
    expect(WRITE.invoke(ctx({ observe }), []).observe).toBe(observe);
    expect('observe' in WRITE.invoke(ctx(), [])).toBe(false);
  });
});
