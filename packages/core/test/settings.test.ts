import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PREFERENCES, repoKey } from '@feathertree/domain';
import { removeDir, tempDirFor } from '@feathertree/testkit';
import {
  AppSettingsStore,
  DEFAULT_LAYOUT,
  DEFAULT_SETTINGS,
  isLegacySettings,
  migrateLegacySettings,
  normalizeLayout,
  normalizeSettings,
  repositorySettingsFor,
  sshKeyFor,
  withRepositorySettings,
  type SettingsPaths,
} from '../src/index.js';

/*
 * 設定（docs/08-refactor-plan.md 4.9、R5）。
 *
 * 項目の定義（既定値・上下限）そのものは domain のテストが見る。ここで見るのは、
 *   - settings.json / layout.json の読み込み（不正な値で起動を止めない）
 *   - OS の規則に依る検査（SSH 鍵は絶対パスだけ）
 *   - 旧い平たい形式からの移し替え（**値を保ったまま移る**こと）
 *   - 区分ごと・項目単位の更新と、保存
 */

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = tempDirFor('core-tests');
  await mkdir(dir, { recursive: true });
  created.push(dir);
  return dir;
}

function pathsIn(dir: string): SettingsPaths {
  return { settings: join(dir, 'settings.json'), layout: join(dir, 'layout.json') };
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await removeDir(dir);
  }
});

/*
 * 絶対パスかどうかの判定は実行している OS の規則に従うので、素材のパスは OS に合わせる
 * （Windows 以外で `D:\...` を使うと相対パス扱いになり、全件が捨てられてしまう）。
 */
const REPO = process.platform === 'win32' ? 'D:\\work\\' : '/work/';
const KEY = process.platform === 'win32' ? 'C:\\keys\\' : '/keys/';

describe('settings.json の読み込み', () => {
  it('null / 非オブジェクトは既定値そのもの', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings('nope')).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it('未知・不正な値は既定値で埋める（起動を止めない）', () => {
    const s = normalizeSettings({
      preferences: { theme: 'rainbow', diffContextLines: -5, logPageSize: 999999, refocusUpdateMode: 'sometimes', unknownKey: 1 },
      workspace: { recentRepositories: ['a', 42, null, 'b'] },
      internal: 'nope',
    });
    expect(s.preferences.theme).toBe(DEFAULT_PREFERENCES.theme);
    expect(s.preferences.diffContextLines).toBe(0);
    expect(s.preferences.logPageSize).toBe(2000);
    expect(s.preferences.refocusUpdateMode).toBe('auto');
    expect('unknownKey' in s.preferences).toBe(false);
    expect(s.workspace.recentRepositories).toEqual(['a', 'b']);
    expect(s.internal).toEqual(DEFAULT_SETTINGS.internal);
  });

  it('有効な値は保持する', () => {
    const s = normalizeSettings({ preferences: { theme: 'phoenix-dark', noRenames: true, refocusUpdateMode: 'modal' } });
    expect(s.preferences.theme).toBe('phoenix-dark');
    expect(s.preferences.noRenames).toBe(true);
    expect(s.preferences.refocusUpdateMode).toBe('modal');
  });

  /*
   * gitPath は「絶対パス必須」にしない（既に相対パスを書いている利用者の設定を、
   * 更新しただけで黙って自動探索へ戻さないため）。新しい値の検証は main 側が行う。
   */
  it('gitPath は相対パスでも保つ（後方互換。検証は main の設定の更新の口）', () => {
    expect(normalizeSettings({ preferences: { gitPath: 'git.exe' } }).preferences.gitPath).toBe('git.exe');
  });

  it('更新通知の記録: 時刻は 0 以上の数だけ、版は空でない文字列だけ', () => {
    const internal = (raw: unknown) => normalizeSettings({ internal: raw }).internal;
    expect(internal({}).lastUpdateCheckAt).toBeNull();
    expect(internal({ lastUpdateCheckAt: 'yesterday' }).lastUpdateCheckAt).toBeNull();
    expect(internal({ lastUpdateCheckAt: -5 }).lastUpdateCheckAt).toBeNull();
    expect(internal({ lastUpdateCheckAt: 1_700_000_000_000 }).lastUpdateCheckAt).toBe(1_700_000_000_000);
    expect(internal({ lastUpdateCheckAt: 12.7 }).lastUpdateCheckAt).toBe(13);
    expect(internal({ dismissedUpdateVersion: '' }).dismissedUpdateVersion).toBeNull();
    expect(internal({ dismissedUpdateVersion: 42 }).dismissedUpdateVersion).toBeNull();
    expect(internal({ dismissedUpdateVersion: '1.3.0' }).dismissedUpdateVersion).toBe('1.3.0');
  });
});

describe('リポジトリ別の値（SSH 鍵は決定 13 の追記）', () => {
  const repos = (raw: unknown) => normalizeSettings({ repositories: raw }).repositories;
  const keyOf = (raw: unknown, root: string): string | null =>
    sshKeyFor(normalizeSettings({ repositories: raw }), root);

  it('既定は空（何も注入しない＝OS の機構に委譲）', () => {
    expect(DEFAULT_SETTINGS.repositories).toEqual({});
    expect(sshKeyFor(DEFAULT_SETTINGS, REPO + 'alpha')).toBeNull();
  });

  it('リポジトリごとに独立して保つ', () => {
    const raw = {
      [REPO + 'alpha']: { sshKeyPath: KEY + 'alpha' },
      [REPO + 'beta']: { sshKeyPath: KEY + 'beta' },
    };
    expect(keyOf(raw, REPO + 'alpha')).toBe(KEY + 'alpha');
    expect(keyOf(raw, REPO + 'beta')).toBe(KEY + 'beta');
    expect(keyOf(raw, REPO + 'gamma')).toBeNull();
  });

  it('鍵は正規化したルート。区切りや大文字小文字、末尾の区切りが違っても同じリポジトリとして引ける', () => {
    const raw = { [REPO + 'Alpha']: { sshKeyPath: KEY + 'a' } };
    const variant = (REPO + 'ALPHA').split(String.fromCharCode(92)).join('/') + '/';
    expect(keyOf(raw, variant)).toBe(KEY + 'a');
    expect(Object.keys(repos(raw))).toEqual([repoKey(REPO + 'Alpha')]);
  });

  it('値が相対パス・bare 名の鍵は捨てる（ssh の引数になるため）', () => {
    expect(keyOf({ [REPO + 'a']: { sshKeyPath: 'id_ed25519' } }, REPO + 'a')).toBeNull();
    expect(keyOf({ [REPO + 'a']: { sshKeyPath: '.ssh/id_ed25519' } }, REPO + 'a')).toBeNull();
  });

  it('リポジトリの鍵が絶対パスでない項目は捨てる', () => {
    expect(repos({ relative: { sshKeyPath: KEY + 'a' } })).toEqual({});
  });

  it('制御文字・空文字・文字列以外の鍵は捨てる。**他の項目は残す**', () => {
    const kept = repos({
      [REPO + 'bad']: { sshKeyPath: KEY + 'a\nb' },
      [REPO + 'empty']: { sshKeyPath: '' },
      [REPO + 'num']: { sshKeyPath: 42 },
      [REPO + 'ok']: { sshKeyPath: KEY + 'ok' },
    });
    expect(Object.keys(kept)).toEqual([repoKey(REPO + 'ok')]);
  });

  it('長すぎるパスの鍵は捨てる', () => {
    expect(repos({ [REPO + 'a']: { sshKeyPath: KEY + 'a'.repeat(5000) } })).toEqual({});
  });

  it('件数の上限で打ち切る（際限なく育たない）', () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 150; i += 1) many[REPO + 'r' + String(i)] = { sshKeyPath: KEY + 'k' + String(i) };
    expect(Object.keys(repos(many))).toHaveLength(100);
  });

  it('辞書でない値は空に落とす', () => {
    expect(repos('nonsense')).toEqual({});
    expect(repos(null)).toEqual({});
  });

  it('展開中のフォルダは、壊れた値を捨てて文字列だけを残す。空になった項目は辞書に残さない', () => {
    const kept = repos({
      [REPO + 'repo']: { branchExpanded: ['local:feature', 42, null, 'remote:origin'] },
      [REPO + 'empty']: { branchExpanded: [] },
      [REPO + 'bad']: { branchExpanded: 'not-an-array' },
    });
    expect(kept).toEqual({
      [repoKey(REPO + 'repo')]: { sshKeyPath: null, branchExpanded: ['local:feature', 'remote:origin'] },
    });
  });

  it('1 つのリポジトリの値を書き換えても、他のリポジトリの値は変わらない。既定値に戻った項目は外れる', () => {
    let s = withRepositorySettings(DEFAULT_SETTINGS, REPO + 'a', { sshKeyPath: KEY + 'a' });
    s = withRepositorySettings(s, REPO + 'b', { branchExpanded: ['local:x'] });
    expect(repositorySettingsFor(s, REPO + 'a')).toEqual({ sshKeyPath: KEY + 'a', branchExpanded: [] });
    expect(repositorySettingsFor(s, REPO + 'b')).toEqual({ sshKeyPath: null, branchExpanded: ['local:x'] });

    s = withRepositorySettings(s, REPO + 'a', { sshKeyPath: null });
    expect(Object.keys(s.repositories)).toEqual([repoKey(REPO + 'b')]);
  });
});

describe('layout.json の読み込み（renderer のもの。main は表の範囲に収めて保存するだけ）', () => {
  it('何も無ければ既定値', () => {
    expect(normalizeLayout(undefined)).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout({})).toEqual(DEFAULT_LAYOUT);
  });

  it('寸法は表の範囲に収める。数でなければ既定値', () => {
    expect(normalizeLayout({ branchLocalHeight: 5 }).branchLocalHeight).toBe(80);
    expect(normalizeLayout({ branchLocalHeight: 99999 }).branchLocalHeight).toBe(4000);
    expect(normalizeLayout({ branchLocalHeight: 300 }).branchLocalHeight).toBe(300);
    expect(normalizeLayout({ commandLogHeight: 1 }).commandLogHeight).toBe(120);
    expect(normalizeLayout({ commandLogHeight: 99999 }).commandLogHeight).toBe(800);
    expect(normalizeLayout({ stagedHeight: 'tall' }).stagedHeight).toBe(180);
    expect(normalizeLayout({ excelFileListWidth: 50 }).excelFileListWidth).toBe(120);
    expect(normalizeLayout({ unityHierarchyWidth: 1 }).unityHierarchyWidth).toBe(160);
  });

  it('モードは知らない値なら差分モードへ落ちる', () => {
    expect(normalizeLayout({ viewMode: 'excel' }).viewMode).toBe('excel');
    expect(normalizeLayout({ viewMode: 'graph' }).viewMode).toBe('diff');
    expect(normalizeLayout({ viewMode: 3 }).viewMode).toBe('diff');
  });

  it('比率は未指定・不正なら null、範囲の外は端へ丸める', () => {
    expect(normalizeLayout({}).centerRatio).toBeNull();
    expect(normalizeLayout({ centerRatio: 'nope' }).centerRatio).toBeNull();
    expect(normalizeLayout({ centerRatio: 0.01 }).centerRatio).toBe(0.1);
    expect(normalizeLayout({ centerRatio: 0.99 }).centerRatio).toBe(0.9);
    expect(normalizeLayout({ centerRatio: 0.6 }).centerRatio).toBe(0.6);
  });

  /*
   * 畳めるペインはブランチペインと Excel ファイル一覧の 2 つだけ（決定 27 / 決定 33 による改定）。
   * 三つ目のキーを足さないことを、ここで固定しておく。
   */
  it('折り畳みの状態は branchPaneCollapsed と excelFileListCollapsed の 2 つだけ', () => {
    const keys = Object.keys(DEFAULT_LAYOUT).filter((k) => k.toLowerCase().includes('collapsed'));
    expect(keys.sort()).toEqual(['branchPaneCollapsed', 'excelFileListCollapsed']);
    // 2 つは独立している
    expect(normalizeLayout({ excelFileListCollapsed: true }).branchPaneCollapsed).toBe(false);
  });
});

describe('旧い形式（平たい 1 ファイル）からの移し替え', () => {
  /** 2026-11-22 より前の settings.json（実物の形）。 */
  const OLD = {
    gitPath: null,
    sshKeyPaths: { [REPO + 'alpha']: KEY + 'alpha' },
    theme: 'phoenix-dark',
    noRenames: true,
    untrackedFiles: 'normal', // 廃止済みの項目が残っていても読める
    diffContextLines: 5,
    diffMaxLines: 30000,
    logPageSize: 500,
    logCurrentBranchOnly: true,
    confirmCommitAndPush: false,
    viewMode: 'log',
    logDetailHeight: 300,
    commitFileListWidth: 280,
    stashDetailHeight: 310,
    stashFileListWidth: 290,
    unityHierarchyWidth: 400,
    excelFileListWidth: 270,
    excelFileListCollapsed: true,
    tabShowCurrentInfo: false,
    paneWidths: { left: 333, center: 444, centerRatio: 0.42 },
    branchLocalHeight: 222,
    branchPaneCollapsed: true,
    branchExpanded: { [REPO + 'alpha']: ['local:feature'], [REPO + 'beta']: ['remote:origin'] },
    commandLogHeight: 250,
    stagedHeight: 330,
    refocusUpdateMode: 'modal',
    recentRepositories: [REPO + 'alpha', REPO + 'beta'],
    openRepositories: [REPO + 'alpha'],
    checkForUpdates: false,
    lastUpdateCheckAt: 1_700_000_000_000,
    dismissedUpdateVersion: '0.3.1',
  };

  it('旧い形式を見分ける（version が無く、中身がある）', () => {
    expect(isLegacySettings(OLD)).toBe(true);
    expect(isLegacySettings({ version: 2, preferences: {} })).toBe(false);
    expect(isLegacySettings({})).toBe(false);
    expect(isLegacySettings(undefined)).toBe(false);
  });

  it('好み・ワークスペース・内部の記録は、値を保ったまま同じ名前で移る', () => {
    const { settings } = migrateLegacySettings(OLD);
    expect(settings.preferences).toEqual({
      gitPath: null,
      theme: 'phoenix-dark',
      noRenames: true,
      diffContextLines: 5,
      diffMaxLines: 30000,
      logPageSize: 500,
      logCurrentBranchOnly: true,
      confirmCommitAndPush: false,
      tabShowCurrentInfo: false,
      refocusUpdateMode: 'modal',
      checkForUpdates: false,
    });
    expect(settings.workspace).toEqual({
      openRepositories: [REPO + 'alpha'],
      recentRepositories: [REPO + 'alpha', REPO + 'beta'],
    });
    expect(settings.internal).toEqual({ lastUpdateCheckAt: 1_700_000_000_000, dismissedUpdateVersion: '0.3.1' });
  });

  it('レイアウトは layout.json の側へ移る（paneWidths は名前が変わる）', () => {
    const { layout } = migrateLegacySettings(OLD);
    expect(layout).toEqual({
      viewMode: 'log',
      branchPaneCollapsed: true,
      excelFileListCollapsed: true,
      centerRatio: 0.42,
      branchPaneWidth: 333,
      centerWidth: 444,
      branchLocalHeight: 222,
      stagedHeight: 330,
      commandLogHeight: 250,
      logDetailHeight: 300,
      commitFileListWidth: 280,
      stashDetailHeight: 310,
      stashFileListWidth: 290,
      unityHierarchyWidth: 400,
      excelFileListWidth: 270,
    });
  });

  it('リポジトリ別の 2 つの辞書は、正規化したルートを鍵にした 1 つへまとまる', () => {
    const { settings } = migrateLegacySettings(OLD);
    expect(repositorySettingsFor(settings, REPO + 'alpha')).toEqual({
      sshKeyPath: KEY + 'alpha',
      branchExpanded: ['local:feature'],
    });
    expect(repositorySettingsFor(settings, REPO + 'beta')).toEqual({ sshKeyPath: null, branchExpanded: ['remote:origin'] });
    expect(Object.keys(settings.repositories).sort()).toEqual([repoKey(REPO + 'alpha'), repoKey(REPO + 'beta')].sort());
  });

  it('範囲の外の値は、今までと同じ規則で端へ丸める（移行で既定値に戻さない）', () => {
    const { settings, layout } = migrateLegacySettings({ diffContextLines: 99, paneWidths: { left: 5 }, stagedHeight: 99999 });
    expect(settings.preferences.diffContextLines).toBe(20);
    expect(layout.branchPaneWidth).toBe(120);
    expect(layout.stagedHeight).toBe(4000);
    // 書かれていなかった項目は既定値
    expect(layout.centerRatio).toBeNull();
    expect(layout.centerWidth).toBe(420);
  });
});

describe('AppSettingsStore', () => {
  it('ファイルが無ければ既定値で始まる', async () => {
    const store = new AppSettingsStore(pathsIn(await tempDir()));
    expect(await store.load()).toEqual(DEFAULT_SETTINGS);
    expect(store.layout).toEqual(DEFAULT_LAYOUT);
  });

  it('壊れた JSON でも既定値で続行する', async () => {
    const paths = pathsIn(await tempDir());
    await writeFile(paths.settings, '{ this is not json', 'utf8');
    await writeFile(paths.layout, '[[[', 'utf8');
    const store = new AppSettingsStore(paths);
    expect(await store.load()).toEqual(DEFAULT_SETTINGS);
    expect(store.layout).toEqual(DEFAULT_LAYOUT);
  });

  it('好みの更新は項目単位で、保存して読み直せる', async () => {
    const dir = await tempDir();
    const paths = pathsIn(join(dir, 'nested'));
    const store = new AppSettingsStore(paths);
    await store.load();
    await store.updatePreferences({ theme: 'classic-light' });
    await store.updatePreferences({ noRenames: true });

    const reloaded = new AppSettingsStore(paths);
    const s = await reloaded.load();
    expect(s.preferences.theme).toBe('classic-light');
    expect(s.preferences.noRenames).toBe(true);
    // 触っていない項目は既定値のまま
    expect(s.preferences.logPageSize).toBe(200);

    // 一時ファイル経由で差し替えるので中間ファイルは残らない
    await expect(readFile(`${paths.settings}.tmp`, 'utf8')).rejects.toThrow();
    // ファイルには版が入る
    expect(JSON.parse(await readFile(paths.settings, 'utf8'))).toMatchObject({ version: 2 });
  });

  it('レイアウトの更新は layout.json だけを書き、範囲の外は端へ丸める', async () => {
    const paths = pathsIn(await tempDir());
    const store = new AppSettingsStore(paths);
    await store.load();

    const layout = await store.updateLayout({ stagedHeight: 99999, viewMode: 'log' });

    expect(layout.stagedHeight).toBe(4000);
    expect(layout.viewMode).toBe('log');
    // 寸法のドラッグは好みの保存を通らない（settings.json は作られもしない）
    await expect(readFile(paths.settings, 'utf8')).rejects.toThrow();
    expect(JSON.parse(await readFile(paths.layout, 'utf8'))).toMatchObject({ version: 1, stagedHeight: 4000 });
  });

  it('リポジトリ別の値・ワークスペース・内部の記録を、それぞれの口で書ける', async () => {
    const paths = pathsIn(await tempDir());
    const store = new AppSettingsStore(paths);
    await store.load();
    await store.updateRepository(REPO + 'a', { sshKeyPath: KEY + 'a' });
    await store.updateRepository(REPO + 'a', { branchExpanded: ['local:x'] });
    await store.updateWorkspace({ openRepositories: [REPO + 'a'] });
    await store.updateInternal({ dismissedUpdateVersion: '1.0.0' });

    const reloaded = new AppSettingsStore(paths);
    const s = await reloaded.load();
    expect(repositorySettingsFor(s, REPO + 'a')).toEqual({ sshKeyPath: KEY + 'a', branchExpanded: ['local:x'] });
    expect(s.workspace.openRepositories).toEqual([REPO + 'a']);
    expect(s.internal.dismissedUpdateVersion).toBe('1.0.0');
  });

  it('続けて頼んだ更新が、互いを踏み潰さない', async () => {
    const paths = pathsIn(await tempDir());
    const store = new AppSettingsStore(paths);
    await store.load();

    await Promise.all([
      store.updatePreferences({ theme: 'classic-dark' }),
      store.updatePreferences({ noRenames: true }),
      store.updateLayout({ stagedHeight: 300 }),
      store.updateInternal({ lastUpdateCheckAt: 5 }),
    ]);

    const reloaded = new AppSettingsStore(paths);
    const s = await reloaded.load();
    expect(s.preferences).toMatchObject({ theme: 'classic-dark', noRenames: true });
    expect(s.internal.lastUpdateCheckAt).toBe(5);
    expect(reloaded.layout.stagedHeight).toBe(300);
  });

  it('最近開いたリポジトリを先頭へ移す', async () => {
    const store = new AppSettingsStore(pathsIn(await tempDir()));
    await store.load();
    await store.touchRepository('C:/a');
    await store.touchRepository('C:/b');
    await store.touchRepository('C:/a');
    expect(store.current.workspace.recentRepositories).toEqual(['C:/a', 'C:/b']);
  });

  it('旧い形式の settings.json は、読み込みのときに 2 つのファイルへ移る（値は保つ）', async () => {
    const paths = pathsIn(await tempDir());
    await writeFile(
      paths.settings,
      JSON.stringify({
        theme: 'phoenix-dark',
        noRenames: true,
        viewMode: 'log',
        paneWidths: { left: 333, center: 444, centerRatio: 0.42 },
        stagedHeight: 330,
        sshKeyPaths: { [REPO + 'alpha']: KEY + 'alpha' },
        openRepositories: [REPO + 'alpha'],
      }),
      'utf8',
    );

    const store = new AppSettingsStore(paths);
    const s = await store.load();

    expect(s.preferences).toMatchObject({ theme: 'phoenix-dark', noRenames: true });
    expect(s.workspace.openRepositories).toEqual([REPO + 'alpha']);
    expect(sshKeyFor(s, REPO + 'alpha')).toBe(KEY + 'alpha');
    expect(store.layout).toMatchObject({ viewMode: 'log', branchPaneWidth: 333, centerRatio: 0.42, stagedHeight: 330 });

    // 書き戻されているので、次の起動では移行は走らない（新しい形式として読める）
    const written = JSON.parse(await readFile(paths.settings, 'utf8')) as unknown;
    expect(isLegacySettings(written)).toBe(false);
    expect(written).toMatchObject({ version: 2, preferences: { theme: 'phoenix-dark' } });
    expect(JSON.parse(await readFile(paths.layout, 'utf8'))).toMatchObject({ version: 1, viewMode: 'log' });

    const reloaded = new AppSettingsStore(paths);
    expect(await reloaded.load()).toEqual(s);
    expect(reloaded.layout).toEqual(store.layout);
  });
});
