import { useEffect, useRef } from 'react';

export function MicrophoneMeter({ stream }: { stream: MediaStream | null }) {
  const meter = useRef<HTMLMeterElement>(null);

  useEffect(() => {
    const element = meter.current;
    if (!element || !stream) return;
    const track = stream.getAudioTracks()[0];
    if (!track) return;

    let context: AudioContext | undefined;
    let frame = 0;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(frame);
      element.value = 0;
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    };

    try {
      context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let lastSample = -Infinity;

      const sample = (now: number) => {
        if (track.readyState !== 'live') {
          stop();
          return;
        }
        if (!track.enabled || track.muted) {
          element.value = 0;
        } else if (now - lastSample >= 32) {
          lastSample = now;
          analyser.getFloatTimeDomainData(samples);
          let sumSquares = 0;
          for (const value of samples) sumSquares += value * value;
          // Map RMS decibels to a display range useful for quiet speech.
          const decibels = 10 * Math.log10(sumSquares / samples.length);
          element.value = Math.max(0, Math.min(100, Math.round((decibels + 64) * 100 / 52)));
        }
        frame = requestAnimationFrame(sample);
      };

      void context.resume().then(() => {
        if (!stopped && context?.state === 'running') frame = requestAnimationFrame(sample);
      }).catch(stop);
    } catch {
      stop();
    }
    return stop;
  }, [stream]);

  return <label className="microphone-meter">
    Микрофон
    <meter ref={meter} min={0} max={100} data-active={stream !== null} aria-label="Уровень микрофона" />
  </label>;
}
