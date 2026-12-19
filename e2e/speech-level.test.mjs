import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { initialSpeechMouthState, updateSpeechMouthState } from '../desktop/app/speech-level.mjs';

const pcmFixture = new URL('./fixtures/speech-pause.wav', import.meta.url);

async function readPcm16Wave(url) {
  const bytes = await readFile(url);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'RIFF');
  assert.equal(new TextDecoder().decode(bytes.subarray(8, 12)), 'WAVE');
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = 0;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const chunk = new TextDecoder().decode(bytes.subarray(offset, offset + 4));
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (chunk === 'fmt ') {
      assert.equal(view.getUint16(body, true), 1, 'fixture uses uncompressed PCM');
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    }
    if (chunk === 'data') {
      dataStart = body;
      dataLength = size;
      break;
    }
    offset = body + size + (size % 2);
  }
  assert.equal(bitsPerSample, 16, 'fixture uses 16-bit PCM');
  const samples = new Float32Array(dataLength / 2);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(dataStart + index * 2, true) / 32768;
  }
  return { channels, sampleRate, samples };
}

function frameRms(samples) {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.sqrt(energy / samples.length);
}

function* framesInSeconds(samples, sampleRate, startSeconds, endSeconds, frameMs = 20) {
  const frameSize = Math.round(sampleRate * frameMs / 1000);
  const start = Math.round(startSeconds * sampleRate);
  const end = Math.min(samples.length, Math.round(endSeconds * sampleRate));
  for (let offset = start; offset + frameSize <= end; offset += frameSize) {
    yield samples.subarray(offset, offset + frameSize);
  }
}

test('opens on speech and settles closed through the PCM fixture pause', async () => {
  const { channels, sampleRate, samples } = await readPcm16Wave(pcmFixture);
  assert.equal(channels, 1);
  assert.equal(sampleRate, 16000);

  let state = initialSpeechMouthState();
  let peakOpening = 0;
  for (const frame of framesInSeconds(samples, sampleRate, 0.4, 1.8)) {
    state = updateSpeechMouthState(frameRms(frame), state);
    peakOpening = Math.max(peakOpening, state.opening);
  }
  assert.ok(peakOpening > 0.25, `speech should open the mouth (peak ${peakOpening})`);

  for (const frame of framesInSeconds(samples, sampleRate, 3, 5)) {
    state = updateSpeechMouthState(frameRms(frame), state);
  }
  assert.deepEqual(state, { active: false, opening: 0 });
});

test('uses separate open and close thresholds and smooths changes', () => {
  let state = initialSpeechMouthState();
  state = updateSpeechMouthState(0.01, state);
  assert.deepEqual(state, { active: false, opening: 0 });

  state = updateSpeechMouthState(0.08, state);
  assert.equal(state.active, true);
  assert.ok(state.opening > 0 && state.opening < 1);
  const opening = state.opening;
  state = updateSpeechMouthState(0.01, state);
  assert.equal(state.active, true, 'hysteresis keeps low but audible signal active');
  assert.ok(state.opening < opening, 'release smoothing follows a falling signal');

  for (let index = 0; index < 12; index += 1) state = updateSpeechMouthState(0, state);
  assert.deepEqual(state, { active: false, opening: 0 });
});
