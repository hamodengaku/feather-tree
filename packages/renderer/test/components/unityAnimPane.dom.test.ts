import { afterEach, describe, expect, it } from 'vitest';
import type { UnityAnimKeyDetailDto } from '@feathertree/ipc';
import { entry, type FakeApi } from '../fakeApi.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * `.anim` のドープシート（panes/UnityAnimPane.svelte。決定 32 の 2026-11-26 追記）。
 * 見るのは、カーブの行（パスで畳める）・キーの記号と印・キーを押すと表が出ること・
 * 「1 キーだけステージ」が既存の hunk のステージに流れること・未マージの案内。
 */

afterEach(stop);

let tl: TestingLibrary;

function keyDetail(curveId: string, key: number, alsoStages = 1): UnityAnimKeyDetailDto {
  return {
    curveId,
    key,
    time: '0.25',
    rows: [
      { key: 'time', before: '0.25', after: '0.25', state: 'same', selection: null, alsoStages: 0 },
      { key: 'value.y', before: '1', after: '2', state: 'changed', selection: null, alsoStages: 0 },
    ],
    selection: [{ index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 3, lines: [1, 2] }],
    alsoStages,
  };
}

async function show(setup?: (fake: FakeApi) => void) {
  const booted = await start((f) => {
    f.layout = { ...f.layout, viewMode: 'unity' };
    f.repo('s1').changes = [entry('Assets/Run.anim')];
    f.repo('s1').unityFormat = 'anim';
    f.repo('s1').unityKeyDetails.set('event@0', keyDetail('event', 0, 0));
    f.repo('s1').unityKeyDetails.set('pos@1', keyDetail('pos', 1));
    setup?.(f);
  });
  tl = booted.tl;
  await booted.shell.repo.tree.select({ path: 'Assets/Run.anim', side: 'unstaged' });
  const { default: UnityPane } = await import('../../src/panes/UnityPane.svelte');
  const result = tl.render(UnityPane, { props: { unity: booted.shell.repo.unity } });
  await settle();
  return { ...booted, ...result };
}

function labels(): string[] {
  return [...document.querySelectorAll('.label .name')].map((el) => el.textContent ?? '');
}

describe('UnityAnimPane', () => {
  it('見出しにクリップ設定の新旧、行にイベント・パス・カーブを並べる', async () => {
    await show();
    await tl.waitFor(() => expect(labels()).toContain('Position'));
    expect(labels()).toEqual(['イベント', '（ルート）', 'm_Sprite', 'Root/Body', 'Position', 'Rotation', 'Root/Tail', 'Scale']);
    const head = document.querySelector('.head')?.textContent ?? '';
    expect(head).toMatch(/長さ\s*1\s*→\s*1.2\s*秒/);
  });

  it('キーは記号と印で見分けられ、押すとそのキーの表が出る', async () => {
    const { fake } = await show();
    await tl.waitFor(() => expect(tl.screen.getByRole('button', { name: '0.25 秒（変更）' })).toBeTruthy());
    const removed = tl.screen.getByRole('button', { name: '0.5 秒（削除）' });
    expect(removed.textContent).toBe('◇');
    expect(tl.screen.getAllByRole('button', { name: '0 秒（同じ）' }).length).toBeGreaterThan(0);

    await tl.fireEvent.click(tl.screen.getByRole('button', { name: '0.25 秒（変更）' }));
    await settle();

    expect(fake.last('unity.getKey')).toMatchObject({ curveId: 'pos', key: 1 });
    await tl.waitFor(() => expect(document.querySelector('.detail-head')?.textContent).toContain('Root/Body · Position @ 0.25 秒（8 フレーム）'));
    const changed = document.querySelector('.tr.changed');
    expect(changed?.querySelector('.before')?.textContent).toBe('1');
    expect(changed?.querySelector('.after')?.textContent).toBe('2');
    // 未変更の行は 2 列を結合して 1 回だけ
    expect(document.querySelector('.tr.same .v.same')?.textContent).toBe('0.25');
  });

  it('「1 キーだけステージ」は worktree.stageHunks に流れ、エディタ用カーブの件数を押す前に見せる', async () => {
    const { shell, fake } = await show();
    await shell.repo.unity.selectKey('pos', 1);
    await settle();
    const button = await tl.waitFor(() => tl.screen.getByRole('button', { name: /1 キーだけステージ/ }));
    expect(button.textContent).toContain('⚠');
    expect(button.getAttribute('title')).toContain('m_EditorCurves');

    await tl.fireEvent.click(button);
    await settle();
    expect(fake.last('worktree.stageHunks')).toMatchObject({ path: 'Assets/Run.anim', hunks: [{ index: 0, lines: [1, 2] }] });
  });

  it('パスを畳むと下のカーブが消え、変更があれば ● を出す', async () => {
    await show();
    await tl.waitFor(() => expect(labels()).toContain('Position'));
    const body = [...document.querySelectorAll('.group-label')].find((el) => el.textContent?.includes('Root/Body'));
    const twisty = body?.querySelector('button');
    if (twisty === null || twisty === undefined) throw new Error('畳むボタンが無い');
    await tl.fireEvent.click(twisty);
    await settle();
    expect(labels()).not.toContain('Position');
    expect(body?.querySelector('.dot')).not.toBeNull();
  });

  it('未マージの .anim は案内だけを出す', async () => {
    await show((f) => {
      f.repo('s1').unityAnim = null;
      f.repo('s1').unityStageable = false;
      f.repo('s1').unityRefusal = 'conflict';
    });
    await tl.waitFor(() => expect(tl.screen.getByText(/未マージのアニメーションは、このモードでは解消できません/)).toBeTruthy());
    expect(document.querySelector('.unity-anim-pane')).toBeNull();
  });
});
