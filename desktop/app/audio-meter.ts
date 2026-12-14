/**
 * Converts time-domain samples from an AnalyserNode into a stable 0..100
 * display value. The scale maps -60 dBFS (barely visible) to -6 dBFS (loud
 * speech) and clamps everything outside that range.
 */
export function rmsToLevel(samples: Uint8Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const centered = (sample - 128) / 128;
    sum += centered * centered;
  }
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0.0001) return 0;
  const decibels = 20 * Math.log10(rms);
  const normalized = (decibels + 60) / 54;
  return Math.max(0, Math.min(100, Math.round(normalized * 100)));
}

/**
 * Keeps the meter readable between animation frames. A measured value is
 * shown immediately; when the signal drops, the previous bar decays instead
 * of jumping to zero. A muted or stopped track clears the meter at once.
 */
export function nextMeterLevel(previous: number, measured: number, inactive = false): number {
  if (inactive) return 0;
  const decayed = Math.floor(previous * 0.62);
  return Math.max(0, Math.min(100, Math.max(measured, decayed)));
}
