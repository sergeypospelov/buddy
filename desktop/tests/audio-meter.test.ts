import assert from 'node:assert/strict';
import test from 'node:test';

import { nextMeterLevel, rmsToLevel } from '../app/audio-meter.ts';

function samplesWithAmplitude(amplitude: number, length = 1024): Uint8Array {
  const samples = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    samples[index] = Math.round(128 + Math.sin((index / length) * Math.PI * 4) * 128 * amplitude);
  }
  return samples;
}

test('a louder signal produces a larger meter value', () => {
  const whisper = rmsToLevel(samplesWithAmplitude(0.02));
  const loud = rmsToLevel(samplesWithAmplitude(0.6));
  assert.ok(whisper > 0, `whisper level ${whisper}`);
  assert.ok(loud > whisper + 30, `loud ${loud} should be much larger than whisper ${whisper}`);
});

test('digital silence reads zero', () => {
  assert.equal(rmsToLevel(new Uint8Array(1024).fill(128)), 0);
});

test('decay quiets the bar without snapping to zero', () => {
  const quiet = nextMeterLevel(80, 0);
  assert.ok(quiet > 0 && quiet < 80, `decayed level ${quiet}`);
  assert.ok(nextMeterLevel(quiet, 0) < quiet);
});

test('an inactive track clears the meter immediately', () => {
  assert.equal(nextMeterLevel(80, 80, true), 0);
});
