import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { falAdapter } from './fal';

describe('falAdapter.mapInput', () => {
  const videoCases: Array<{ model: string; kind: 'video'; raw: Record<string, unknown>; expected: Record<string, unknown> }> = [
    {
      model: 'fal-ai/kling-video/v2/master/text-to-video',
      kind: 'video',
      raw: { prompt: 'a cat', duration: 8, aspect_ratio: '16:9' },
      expected: { prompt: 'a cat', duration: '10', aspect_ratio: '16:9' },
    },
    {
      model: 'fal-ai/kling-video/v2/master/text-to-video',
      kind: 'video',
      raw: { prompt: 'a cat', duration: '5' },
      expected: { prompt: 'a cat', duration: '5' },
    },
    {
      model: 'fal-ai/kling-video/v2/master/image-to-video',
      kind: 'video',
      raw: { prompt: 'a cat dancing', image_url: 'https://example.com/cat.jpg', duration: 4 },
      expected: { prompt: 'a cat dancing', image_url: 'https://example.com/cat.jpg', duration: '5' },
    },
    {
      model: 'fal-ai/minimax/hailuo-02/standard/text-to-video',
      kind: 'video',
      raw: { prompt: 'ocean', duration: 8 },
      expected: { prompt: 'ocean', duration: '10' },
    },
    {
      model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
      kind: 'video',
      raw: { prompt: 'ocean moving', image_url: 'https://example.com/ocean.jpg', duration: 6, resolution: '720p' },
      expected: { prompt: 'ocean moving', image_url: 'https://example.com/ocean.jpg', duration: '6', resolution: '768P' },
    },
    {
      model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
      kind: 'video',
      raw: { prompt: 'ocean moving', image_url: 'https://example.com/ocean.jpg', duration: 6, resolution: '768P' },
      expected: { prompt: 'ocean moving', image_url: 'https://example.com/ocean.jpg', duration: '6', resolution: '768P' },
    },
    {
      model: 'fal-ai/wan/v2.2-5b/text-to-video',
      kind: 'video',
      raw: { prompt: 'robot', duration: 8, aspect_ratio: '16:9', resolution: '720p' },
      // duration does not exist on this model → dropped
      expected: { prompt: 'robot', aspect_ratio: '16:9', resolution: '720p' },
    },
    {
      model: 'fal-ai/wan/v2.2-5b/image-to-video',
      kind: 'video',
      raw: { prompt: 'robot moving', image_url: 'https://example.com/robot.jpg', aspect_ratio: 'auto', resolution: '580p' },
      expected: { prompt: 'robot moving', image_url: 'https://example.com/robot.jpg', aspect_ratio: 'auto', resolution: '580p' },
    },
    {
      model: 'fal-ai/ltx-video-13b-distilled',
      kind: 'video',
      raw: { prompt: 'forest', duration: 8, aspect_ratio: '1:1', resolution: '480p' },
      // duration does not exist on this model → dropped
      expected: { prompt: 'forest', aspect_ratio: '1:1', resolution: '480p' },
    },
    {
      model: 'fal-ai/some-future-model',
      kind: 'video',
      raw: { prompt: 'future', duration: 8, aspect_ratio: '16:9' },
      // unknown model pass-through
      expected: { prompt: 'future', duration: 8, aspect_ratio: '16:9' },
    },
  ];

  const audioCases: Array<{ model: string; kind: 'audio'; raw: Record<string, unknown>; expected: Record<string, unknown> }> = [
    {
      model: 'cassetteai/music-generator',
      kind: 'audio',
      raw: { prompt: 'lofi', duration: 45 },
      expected: { prompt: 'lofi', duration: 45 },
    },
    {
      model: 'cassetteai/music-generator',
      kind: 'audio',
      raw: { prompt: 'lofi', duration: '45.7' },
      expected: { prompt: 'lofi', duration: 46 },
    },
    {
      model: 'fal-ai/ace-step',
      kind: 'audio',
      raw: { prompt: 'upbeat pop', lyrics: 'hello world', duration: 120 },
      expected: { tags: 'upbeat pop', lyrics: 'hello world', duration: 120 },
    },
    {
      model: 'fal-ai/diffrhythm',
      kind: 'audio',
      raw: { prompt: 'melancholic piano', lyrics: 'verse one', duration: 100 },
      expected: { lyrics: 'verse one', style_prompt: 'melancholic piano', music_duration: '95s' },
    },
    {
      model: 'fal-ai/diffrhythm',
      kind: 'audio',
      raw: { prompt: 'melancholic piano', duration: 285 },
      expected: { lyrics: 'melancholic piano', style_prompt: 'melancholic piano', music_duration: '285s' },
    },
    {
      model: 'fal-ai/diffrhythm',
      kind: 'audio',
      raw: { prompt: 'melancholic piano', lyrics: 'verse two', duration: '95s' },
      expected: { lyrics: 'verse two', style_prompt: 'melancholic piano', music_duration: '95s' },
    },
    {
      model: 'fal-ai/stable-audio-25/text-to-audio',
      kind: 'audio',
      raw: { prompt: 'drone', duration: '44.2' },
      expected: { prompt: 'drone', seconds_total: 44 },
    },
    {
      model: 'fal-ai/lyria2',
      kind: 'audio',
      raw: { prompt: 'ambient', duration: 60, lyrics: 'la la la' },
      // duration/lyrics are not supported on this model → dropped
      expected: { prompt: 'ambient' },
    },
    {
      // minimax-music is unusable via this tool; registry.ts pre-flight-errors it
      // before runMediaJob. The adapter safety-net only forwards prompt.
      model: 'fal-ai/minimax-music',
      kind: 'audio',
      raw: { prompt: 'clone this', duration: 30, lyrics: 'words' },
      expected: { prompt: 'clone this' },
    },
    {
      model: 'fal-ai/unknown-audio-model',
      kind: 'audio',
      raw: { prompt: 'unknown', duration: 30 },
      expected: { prompt: 'unknown', duration: 30 },
    },
  ];

  for (const { model, kind, raw, expected } of [...videoCases, ...audioCases]) {
    test(`${kind} → ${model}`, () => {
      const out = falAdapter.mapInput!(model, raw, kind);
      assert.deepEqual(out, expected);
    });
  }
});

describe('falAdapter.errorMsg', () => {
  test('flattens Pydantic detail arrays', () => {
    const msg = falAdapter.errorMsg({
      detail: [
        { loc: ['body', 'duration'], msg: 'value is not a valid enumeration member', type: 'type_error.enum' },
        { loc: ['body', 'aspect_ratio'], msg: 'unexpected value', type: 'value_error' },
      ],
    });
    assert.equal(msg, 'body.duration: value is not a valid enumeration member; body.aspect_ratio: unexpected value');
  });

  test('falls back to string fields', () => {
    assert.equal(falAdapter.errorMsg({ error: 'rate limited' }), 'rate limited');
    assert.equal(falAdapter.errorMsg({ message: 'oops' }), 'oops');
    assert.equal(falAdapter.errorMsg({ detail: 'plain string' }), 'plain string');
  });
});
