import { describe, expect, it } from 'vitest';
import { mediaKindOf } from '../src/index.js';

describe('画像・音声のプレビューの対象（決定 37）', () => {
  it('拡張子だけで決める（大文字も同じ。知らないものは null）', () => {
    expect(['a.png', 'x/B.JPG', 'c.jpeg'].map(mediaKindOf)).toEqual(['image', 'image', 'image']);
    expect(['a.wav', 'b.OGG', 'c.mp3'].map(mediaKindOf)).toEqual(['audio', 'audio', 'audio']);
    expect(['a.png.meta', 'b.tga', 'png', 'c.gif'].map(mediaKindOf)).toEqual([null, null, null, null]);
  });
});
