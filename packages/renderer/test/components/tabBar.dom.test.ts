import { afterEach, describe, expect, it } from 'vitest';
import { HEAD, branch } from '../fakeApi.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * タブ段（components/TabBar.svelte）。見るのは、開いているセッションがタブとして並び、
 * 押すとそのタブへ切り替わり、× で閉じられること。
 * ブランチ名の丸と件名は**アクティブなタブだけ**に出る（他のタブの状態は手元に無い。決定 24）。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show() {
  const booted = await start((f) => {
    const one = f.repo('s1');
    one.head = { ...HEAD, branch: 'feature/topic' };
    one.branches = [branch('feature/topic', { isHead: true, subject: 'とても長い件名を打ち切る確認' })];
    const two = f.repo('s2');
    two.head = { ...HEAD, branch: 'other' };
    two.branches = [branch('other', { isHead: true, subject: '短い件名' })];
  });
  tl = booted.tl;
  const { default: TabBar } = await import('../../src/components/TabBar.svelte');
  tl.render(TabBar);
  await settle();
  return booted;
}

function tab(name: string): HTMLElement {
  const found = tl.screen.getAllByRole('tab').find((el) => el.textContent?.includes(name) === true);
  if (found === undefined) throw new Error(`タブが無い: ${name}`);
  return found;
}

/** タブの × ボタン（タブのラベルの隣）。 */
function closeButtonOf(name: string): HTMLElement {
  const close = tab(name).parentElement?.querySelector<HTMLElement>('.tab-close') ?? null;
  if (close === null) throw new Error(`× が無い: ${name}`);
  return close;
}

/**
 * 出入りの途中の読み込み帯（fade）を後始末で外すと、happy-dom は Animation の finished を
 * AbortError で reject し、誰も受けていないので「未処理の reject」になる。実物では起きない環境の都合なので、
 * 描かれている帯のアニメーションの finished を受けておく（実時間で出入りが終わるのを待たないため）。
 */
function ignoreCancelledFades(): void {
  for (const band of document.querySelectorAll('.tab-band')) {
    for (const animation of band.getAnimations()) void animation.finished.catch(() => undefined);
  }
}

describe('TabBar', () => {
  it('セッションをタブとして並べ、アクティブなタブだけが選ばれている', async () => {
    await show();
    const tabs = tl.screen.getAllByRole('tab');
    expect(tabs.map((t) => t.querySelector('.tab-repo')?.textContent)).toEqual(['repo-one', 'repo-two']);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    expect(tab('repo-one').parentElement?.classList.contains('active')).toBe(true);
  });

  it('ブランチ名（最終セグメント）と件名（10 文字で打ち切り）は、アクティブなタブだけに出る', async () => {
    await show();
    await tl.waitFor(() => expect(tab('repo-one').querySelector('.tab-branch')?.textContent).toBe('topic'));
    expect(tab('repo-one').querySelector('.tab-subject')?.textContent).toBe('とても長い件名を打ち…');
    // 省いた分は title で読める
    expect(tab('repo-one').getAttribute('title')).toBe(['D:/repo-one', 'feature/topic', 'とても長い件名を打ち切る確認'].join('\n'));
    expect(tab('repo-two').querySelector('.tab-branch')).toBeNull();
    expect(tab('repo-two').querySelector('.tab-subject')).toBeNull();
    expect(tab('repo-two').getAttribute('title')).toBe('D:/repo-two');
  });

  it('タブを押すとそのタブへ切り替わり、ブランチ名と件名もそちらへ移る', async () => {
    const { shell, fake } = await show();
    await tl.fireEvent.click(tab('repo-two'));
    await settle();
    expect(shell.activeId).toBe('s2');
    // まだ読んでいないタブなので、読み込み帯が遅延なしで出る（時間の規則は tabActivity.test.ts）
    expect(tab('repo-two').parentElement?.querySelector('.tab-band')).not.toBeNull();
    ignoreCancelledFades();
    expect(fake.last('session.activate')).toEqual({ session: 's2' });
    expect(tab('repo-two').getAttribute('aria-selected')).toBe('true');
    await tl.waitFor(() => expect(tab('repo-two').querySelector('.tab-branch')?.textContent).toBe('other'));
    expect(tab('repo-two').querySelector('.tab-subject')?.textContent).toBe('短い件名');
    expect(tab('repo-one').querySelector('.tab-branch')).toBeNull();
  });

  it('× で閉じると、そのタブが消えて残りのタブがアクティブになる', async () => {
    const { shell, fake } = await show();
    await tl.fireEvent.click(closeButtonOf('repo-one'));
    await settle();
    expect(fake.last('session.close')).toEqual({ session: 's1' });
    expect(tl.screen.getAllByRole('tab').map((t) => t.querySelector('.tab-repo')?.textContent)).toEqual(['repo-two']);
    expect(shell.activeId).toBe('s2');
  });

  it('「＋」は「リポジトリを開く」のメニューを出す', async () => {
    const { shell } = await show();
    expect(shell.openRepoMenu).toBeNull();
    await tl.fireEvent.click(tl.screen.getByTitle('リポジトリを開く'));
    expect(shell.openRepoMenu).not.toBeNull();
  });
});
