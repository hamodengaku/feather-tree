import { afterEach, describe, expect, it } from 'vitest';
import { branch } from '../fakeApi.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * ブランチペイン（panes/BranchPane.svelte）。見るのは、ローカル／リモートの描画・現在のブランチの印・
 * フォルダの開閉、そして**ペインを破棄して作り直してもフォルダの開閉が残る**こと
 * （展開の状態は状態層の RefsStore が持ち、リポジトリごとの設定に保存する。docs/08-refactor-plan.md R6）。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show() {
  const booted = await start((f) => {
    f.repo('s1').branches = [
      branch('main', { isHead: true }),
      branch('feature/login'),
      branch('feature/logout'),
      branch('origin/main', { refName: 'refs/remotes/origin/main', isRemote: true }),
      branch('origin/feature/login', { refName: 'refs/remotes/origin/feature/login', isRemote: true }),
    ];
  });
  tl = booted.tl;
  const { default: BranchPane } = await import('../../src/panes/BranchPane.svelte');
  const result = tl.render(BranchPane);
  await settle();
  return { ...booted, ...result, BranchPane };
}

/** 見出し（h2）の属する一覧（section）。 */
function section(name: 'ローカル' | 'リモート'): HTMLElement {
  const heading = tl.screen.getByRole('heading', { name: new RegExp(name) });
  const found = heading.closest('section');
  if (found === null) throw new Error('一覧が無い: ' + name);
  return found;
}

function folder(scope: 'ローカル' | 'リモート', label: string): HTMLElement {
  return tl.within(section(scope)).getByRole('button', { name: new RegExp(label) });
}

/** 一覧に見えている行のラベル（フォルダの三角を除いた名前）。 */
function labels(scope: 'ローカル' | 'リモート'): string[] {
  return [...section(scope).querySelectorAll('li .name')].map((el) => el.textContent ?? '');
}

describe('BranchPane', () => {
  it('ローカルとリモートを分けて件数とともに出す。フォルダは既定で畳まれている', async () => {
    await show();
    await tl.waitFor(() => expect(labels('ローカル')).toContain('main'));

    expect(section('ローカル').querySelector('h2')?.textContent).toContain('3');
    expect(section('リモート').querySelector('h2')?.textContent).toContain('2');
    // feature/ は畳まれていて、中の枝は見えない
    expect(folder('ローカル', 'feature').getAttribute('aria-expanded')).toBe('false');
    expect(labels('ローカル')).not.toContain('login');
    expect(labels('リモート')).toContain('origin');
  });

  it('現在のブランチ（HEAD）の行に印を付ける。ほかの行には付けない', async () => {
    await show();
    await tl.waitFor(() => expect(labels('ローカル')).toContain('main'));
    const rows = [...section('ローカル').querySelectorAll('li:not(.folder)')];
    const main = rows.find((li) => li.querySelector('.name')?.textContent === 'main');
    expect(main?.classList.contains('current')).toBe(true);
    expect(main?.querySelector('.dot')?.textContent).toBe('●');
    for (const li of rows.filter((r) => r !== main)) expect(li.classList.contains('current')).toBe(false);
  });

  it('フォルダを押すと開いて中の枝が見え、展開の状態を保存する', async () => {
    const { fake } = await show();
    await tl.waitFor(() => folder('ローカル', 'feature'));

    await tl.fireEvent.click(folder('ローカル', 'feature'));
    await settle();

    await tl.waitFor(() => expect(labels('ローカル')).toEqual(expect.arrayContaining(['login', 'logout'])));
    expect(folder('ローカル', 'feature').getAttribute('aria-expanded')).toBe('true');
    expect(fake.count('settings.setBranchExpanded')).toBe(1);
  });

  it('ペインを破棄して作り直しても、開いたフォルダは開いたまま・畳んだフォルダは畳んだまま', async () => {
    const { unmount, BranchPane } = await show();
    await tl.waitFor(() => folder('ローカル', 'feature'));
    await tl.fireEvent.click(folder('ローカル', 'feature'));
    await settle();
    await tl.waitFor(() => expect(labels('ローカル')).toContain('login'));

    unmount();
    expect(tl.screen.queryByRole('heading', { name: /ローカル/ })).toBeNull();
    tl.render(BranchPane);
    await settle();

    await tl.waitFor(() => expect(labels('ローカル')).toEqual(expect.arrayContaining(['login', 'logout'])));
    expect(folder('ローカル', 'feature').getAttribute('aria-expanded')).toBe('true');
    expect(folder('リモート', 'origin').getAttribute('aria-expanded')).toBe('false');
  });
});
