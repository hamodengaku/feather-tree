import { describe, expect, it } from 'vitest';
import {
  companionKeys,
  keyRows,
  mergeClips,
  parseUnityFile,
  readAnimClip,
  type ClipSide,
  type MergedClip,
  type MergedCurve,
} from '../src/index.js';

/*
 * `.anim`（AnimationClip）の読み取りと突き合わせ（決定 32 の 2026-11-26 追記）。
 *
 * キーの行の範囲は「1 キーだけステージ」の座標になるので、値と同じくらい厚く見る。
 */

const LF = String.fromCharCode(10);

interface Key {
  readonly t: string;
  readonly v: string;
  readonly out?: string;
}

function vecKey(k: Key, w: boolean): string[] {
  const zero = w ? '{x: 0, y: 0, z: 0, w: 0}' : '{x: 0, y: 0, z: 0}';
  return [
    '      - serializedVersion: 3',
    '        time: ' + k.t,
    '        value: ' + k.v,
    '        inSlope: ' + zero,
    '        outSlope: ' + (k.out ?? zero),
    '        tangentMode: 0',
    '        weightedMode: 0',
  ];
}

function vecCurve(path: string, keys: readonly Key[], w = false, preInfinity = '2'): string[] {
  return [
    '  - curve:',
    '      serializedVersion: 2',
    '      m_Curve:',
    ...keys.flatMap((k) => vecKey(k, w)),
    '      m_PreInfinity: ' + preInfinity,
    '      m_PostInfinity: 2',
    '      m_RotationOrder: 4',
    '    path: ' + path,
  ];
}

function floatCurve(path: string, attribute: string, classId: string, keys: readonly Key[]): string[] {
  return [
    '  - curve:',
    '      serializedVersion: 2',
    '      m_Curve:',
    ...keys.flatMap((k) => [
      '      - serializedVersion: 3',
      '        time: ' + k.t,
      '        value: ' + k.v,
      '        inSlope: 0',
      '        outSlope: 0',
      '        tangentMode: 136',
    ]),
    '      m_PreInfinity: 2',
    '      m_PostInfinity: 2',
    '      m_RotationOrder: 4',
    '    attribute: ' + attribute,
    '    path: ' + path,
    '    classID: ' + classId,
    '    script: {fileID: 0}',
  ];
}

interface ClipSpec {
  readonly stop?: string;
  readonly loop?: string;
  readonly position?: readonly Key[];
  readonly rotation?: readonly Key[];
  readonly editorX?: readonly Key[];
  readonly sprites?: readonly Key[];
  readonly events?: readonly string[];
  readonly preInfinity?: string;
  readonly tail?: boolean;
}

function clip(spec: ClipSpec): string {
  const position = spec.position ?? [
    { t: '0', v: '{x: 0, y: 0, z: 0}' },
    { t: '0.5', v: '{x: 0, y: 1, z: 0}' },
    { t: '1', v: '{x: 0, y: 0, z: 0}' },
  ];
  const rotation = spec.rotation ?? [
    { t: '0', v: '{x: 0, y: 0, z: 0, w: 1}' },
    { t: '1', v: '{x: 0, y: 0, z: 0, w: 1}' },
  ];
  const lines = [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    '--- !u!74 &7400000',
    'AnimationClip:',
    '  m_ObjectHideFlags: 0',
    '  m_CorrespondingSourceObject: {fileID: 0}',
    '  m_Name: Run',
    '  serializedVersion: 7',
    '  m_Legacy: 0',
    '  m_RotationCurves:',
    ...vecCurve('Root/Body', rotation, true),
    '  m_CompressedRotationCurves: []',
    '  m_EulerCurves: []',
    '  m_PositionCurves:',
    ...vecCurve('Root/Body', position, false, spec.preInfinity ?? '2'),
    ...(spec.tail === true ? vecCurve('Root/Tail', [{ t: '0', v: '{x: 1, y: 1, z: 1}' }]) : []),
    '  m_ScaleCurves: []',
    '  m_FloatCurves:',
    ...floatCurve('Root/Body', 'm_IsActive', '1', [{ t: '0', v: '1' }]),
    '  m_PPtrCurves:',
    '  - curve:',
    ...(spec.sprites ?? [{ t: '0', v: '{fileID: 21300000, guid: aaa, type: 3}' }]).flatMap((k) => [
      '    - time: ' + k.t,
      '      value: ' + k.v,
    ]),
    '    attribute: m_Sprite',
    '    path: ',
    '    classID: 212',
    '    script: {fileID: 0}',
    '  m_SampleRate: 30',
    '  m_WrapMode: 0',
    '  m_AnimationClipSettings:',
    '    serializedVersion: 2',
    '    m_StartTime: 0',
    '    m_StopTime: ' + (spec.stop ?? '1'),
    '    m_LoopTime: ' + (spec.loop ?? '1'),
    '  m_EditorCurves:',
    ...floatCurve('Root/Body', 'm_LocalPosition.x', '4', spec.editorX ?? [{ t: '0.5', v: '0' }]),
    '  m_EulerEditorCurves: []',
    '  m_HasGenericRootTransform: 0',
    '  m_Events:',
    ...(spec.events ?? ['0.25']).flatMap((t) => [
      '  - time: ' + t,
      '    functionName: Footstep',
      '    data: ',
      '    intParameter: 0',
    ]),
    '',
  ];
  return lines.join(LF);
}

function side(src: string): ClipSide {
  const file = parseUnityFile(src);
  const read = readAnimClip(file);
  if (read === null) throw new Error('not a clip');
  return { file, clip: read };
}

function curveOf(merged: MergedClip, kind: MergedCurve['kind'], path = 'Root/Body'): MergedCurve {
  const found = merged.curves.find((c) => c.kind === kind && c.path === path);
  if (found === undefined) throw new Error('curve not found: ' + kind + ' ' + path);
  return found;
}

describe('AnimationClip を読む', () => {
  const s = side(clip({}));

  it('設定（サンプルレート・長さ・ループ）を読む', () => {
    expect(s.clip.sampleRate).toBe('30');
    expect(s.clip.stopTime).toBe('1');
    expect(s.clip.loopTime).toBe('1');
  });

  it('カーブを種別・パス・属性つきで読み、空のシーケンス（[]）は飛ばす', () => {
    const kinds = s.clip.curves.map((c) => c.kind + ':' + c.path + ':' + c.attribute);
    expect(kinds).toEqual([
      'event::',
      'position:Root/Body:',
      'rotation:Root/Body:',
      'float:Root/Body:m_IsActive',
      'pptr::m_Sprite',
    ].sort((a, b) => order(a) - order(b)));
  });

  it('キーの時刻と、キーが占める行の範囲を持つ', () => {
    const position = s.clip.curves.find((c) => c.kind === 'position');
    expect(position?.keys.map((k) => k.timeText)).toEqual(['0', '0.5', '1']);
    const lines = s.file.text.split(LF);
    const second = position?.keys[1];
    expect(lines[(second?.startLine ?? 0) - 1]).toBe('      - serializedVersion: 3');
    expect(lines[(second?.endLine ?? 0) - 1]).toBe('        weightedMode: 0');
    expect(second?.indent).toBe(6);
  });

  it('m_PPtrCurves は curve: の直下がキーの並び', () => {
    const pptr = s.clip.curves.find((c) => c.kind === 'pptr');
    expect(pptr?.keys.map((k) => k.timeText)).toEqual(['0']);
  });

  it('エディタ用の複製は一覧とは別に持つ', () => {
    expect(s.clip.editorCurves.map((c) => c.attribute)).toEqual(['m_LocalPosition.x']);
    expect(s.clip.curves.some((c) => c.attribute === 'm_LocalPosition.x')).toBe(false);
  });

  it('AnimationClip でないファイルは null、壊れた入力でも投げない', () => {
    expect(readAnimClip(parseUnityFile('%YAML 1.1' + LF + '--- !u!1 &1' + LF + 'GameObject:' + LF + '  m_Name: a'))).toBeNull();
    const broken = clip({}).slice(0, 700);
    expect(() => readAnimClip(parseUnityFile(broken))).not.toThrow();
  });
});

function order(entry: string): number {
  return ['event', 'position', 'rotation', 'euler', 'scale', 'float', 'pptr'].indexOf(entry.split(':')[0] ?? '');
}

describe('新旧の突き合わせ（キーは時刻だけで対応づける）', () => {
  it('同じ時刻で値が違えば changed、片側だけなら added / removed、移動は推定しない', () => {
    const merged = mergeClips(
      side(clip({})),
      side(
        clip({
          position: [
            { t: '0', v: '{x: 0, y: 0, z: 0}' },
            { t: '0.5', v: '{x: 0, y: 2, z: 0}' },
            { t: '0.75', v: '{x: 0, y: 1, z: 0}' },
            { t: '1.2', v: '{x: 0, y: 0, z: 0}' },
          ],
        }),
      ),
    );
    const position = curveOf(merged, 'position');
    expect(position.mark).toBe('changed');
    expect(position.keys.map((k) => k.timeText + ':' + k.mark)).toEqual([
      '0:same',
      '0.5:changed',
      '0.75:added',
      '1:removed',
      '1.2:added',
    ]);
    expect(curveOf(merged, 'rotation').mark).toBe('same');
  });

  it('時刻の書き方がぶれても、数値が等しければ同じキー', () => {
    const merged = mergeClips(
      side(clip({ position: [{ t: '0.5', v: '{x: 0, y: 1, z: 0}' }] })),
      side(clip({ position: [{ t: '0.50', v: '{x: 0, y: 1, z: 0}' }] })),
    );
    const keys = curveOf(merged, 'position').keys;
    expect(keys).toHaveLength(1);
    expect(keys[0]?.mark).toBe('changed');
  });

  it('接線だけが変わっても changed', () => {
    const merged = mergeClips(
      side(clip({})),
      side(
        clip({
          position: [
            { t: '0', v: '{x: 0, y: 0, z: 0}' },
            { t: '0.5', v: '{x: 0, y: 1, z: 0}', out: '{x: 0, y: 3, z: 0}' },
            { t: '1', v: '{x: 0, y: 0, z: 0}' },
          ],
        }),
      ),
    );
    expect(curveOf(merged, 'position').keys.map((k) => k.mark)).toEqual(['same', 'changed', 'same']);
  });

  it('キーは同じでもカーブの他の欄が変われば、カーブに changed の印を付ける', () => {
    const merged = mergeClips(side(clip({})), side(clip({ preInfinity: '1' })));
    const position = curveOf(merged, 'position');
    expect(position.mark).toBe('changed');
    expect(position.keys.every((k) => k.mark === 'same')).toBe(true);
  });

  it('片側にしか無いカーブは、全キーが added / removed', () => {
    const merged = mergeClips(side(clip({})), side(clip({ tail: true })));
    const tail = curveOf(merged, 'position', 'Root/Tail');
    expect(tail.mark).toBe('added');
    expect(tail.keys.map((k) => k.mark)).toEqual(['added']);
  });

  it('新規ファイル（旧側なし）なら全部 added', () => {
    const merged = mergeClips(null, side(clip({})));
    expect(merged.curves.every((c) => c.mark === 'added')).toBe(true);
  });

  it('イベントは先頭、残りはパス → 種別の順', () => {
    const merged = mergeClips(side(clip({})), side(clip({ tail: true })));
    expect(merged.curves.map((c) => c.kind + ':' + c.path)).toEqual([
      'event:',
      'pptr:',
      'position:Root/Body',
      'rotation:Root/Body',
      'float:Root/Body',
      'position:Root/Tail',
    ]);
  });

  it('見出しの値（長さ・ループ）の新旧', () => {
    const merged = mergeClips(side(clip({})), side(clip({ stop: '1.2', loop: '0' })));
    expect(merged.summary.length).toEqual({ before: '1', after: '1.2' });
    expect(merged.summary.loop).toEqual({ before: '1', after: '0' });
    expect(merged.summary.sampleRate).toEqual({ before: '30', after: '30' });
  });

  it('イベントも時刻で突き合わせる', () => {
    const merged = mergeClips(side(clip({})), side(clip({ events: ['0.25', '0.6'] })));
    expect(curveOf(merged, 'event', '').keys.map((k) => k.mark)).toEqual(['same', 'added']);
  });
});

describe('エディタ用の複製（同じパス・同じ時刻のキーを一緒に入れる）', () => {
  it('位置のキーには m_LocalPosition.* の同じ時刻のキーが付く', () => {
    const merged = mergeClips(side(clip({})), side(clip({ editorX: [{ t: '0.5', v: '2' }] })));
    const position = curveOf(merged, 'position');
    const key = position.keys.find((k) => k.timeText === '0.5');
    if (key === undefined) throw new Error('missing');
    const companions = companionKeys(merged, position, key);
    expect(companions).toHaveLength(1);
    expect(companions[0]?.mark).toBe('changed');
    // 違う時刻のキーには付かない
    const first = position.keys[0];
    if (first === undefined) throw new Error('missing');
    expect(companionKeys(merged, position, first)).toHaveLength(0);
  });

  it('回転・参照のキーには位置の複製は付かない', () => {
    const merged = mergeClips(side(clip({})), side(clip({})));
    const rotation = curveOf(merged, 'rotation');
    const key = rotation.keys[0];
    if (key === undefined) throw new Error('missing');
    expect(companionKeys(merged, rotation, key)).toHaveLength(0);
  });
});

describe('キー 1 つの表', () => {
  it('value・接線を「変数 / 変更前 / 変更後」にし、行番号を持つ', () => {
    const oldSide = side(clip({}));
    const newSide = side(
      clip({
        position: [
          { t: '0', v: '{x: 0, y: 0, z: 0}' },
          { t: '0.5', v: '{x: 0, y: 2, z: 0}' },
          { t: '1', v: '{x: 0, y: 0, z: 0}' },
        ],
      }),
    );
    const key = curveOf(mergeClips(oldSide, newSide), 'position').keys[1];
    if (key === undefined) throw new Error('missing');
    const rows = keyRows(oldSide.file, key.old, newSide.file, key.new);
    const y = rows.find((r) => r.key === 'value.y');
    expect(y?.state).toBe('changed');
    expect(y?.before).toBe('1');
    expect(y?.after).toBe('2');
    expect(rows.find((r) => r.key === 'time')?.state).toBe('same');
    expect(y?.newLines).toEqual([(key.new?.startLine ?? 0) + 2]);
  });

  it('追加されたキーは全行 added', () => {
    const newSide = side(clip({}));
    const key = curveOf(mergeClips(null, newSide), 'position').keys[0];
    if (key === undefined) throw new Error('missing');
    const rows = keyRows(null, null, newSide.file, key.new);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.state === 'added')).toBe(true);
  });
});
