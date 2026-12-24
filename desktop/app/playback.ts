import { api } from './cloud';
let stop = () => {};
export function silence() { stop(); }

export async function play(source: string | Blob, mouth?: HTMLElement | null, interval?: [number, number]) {
  silence();
  const context = new AudioContext();
  const abort = new AbortController();
  let frame = 0;
  stop = () => {
    abort.abort();
    cancelAnimationFrame(frame);
    if (mouth) mouth.style.transform = '';
    void context.close();
    stop = () => {};
  };
  try {
    await context.resume();
    const response = typeof source === 'string'
      ? await api('/v1/speech', {method: 'POST', body: source, signal: abort.signal})
      : new Response(source);
    if (!response.ok) throw Error('audio');
    const audio = context.createBufferSource();
    audio.buffer = await context.decodeAudioData(await response.arrayBuffer());
    if (abort.signal.aborted) return;
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    audio.connect(analyser).connect(context.destination);
    const samples = new Float32Array(analyser.fftSize);
    function animate() {
      if (!mouth || abort.signal.aborted) return;
      analyser.getFloatTimeDomainData(samples);
      const volume = Math.sqrt(samples.reduce((s,n) => s+n*n,0) / samples.length);
      mouth.style.transform = 'scaleY(' + Math.min(7, 1 + volume * 50) + ')';
      frame = requestAnimationFrame(animate);
    }
    audio.onended = () => { if (!abort.signal.aborted) silence(); };
    if (interval && interval[0] >= 0 && interval[1] > interval[0] && interval[1] <= audio.buffer.duration)
      audio.start(0, interval[0], interval[1]-interval[0]);
    else audio.start();
    animate();
  } catch {
    if (!abort.signal.aborted) { silence(); throw Error('playback'); }
  }
}
