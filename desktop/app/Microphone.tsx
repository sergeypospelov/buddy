import { useEffect, useRef, useState } from 'react';

export function Microphone({device, select, stream, disabled}: {
  device: string; select: (id: string) => void; stream: MediaStream | null; disabled: boolean;
}) {
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState('');
  const meter = useRef<HTMLMeterElement>(null);

  useEffect(() => {
    const refresh = async () => {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setInputs(devices.filter(d => d.kind === 'audioinput' && d.deviceId));
    };
    void refresh().catch(() => {});
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', refresh);
  }, [stream, preview]);

  useEffect(() => {
    if (disabled) setPreview(false);
    if (!stream && (!preview || disabled)) return;
    let disposed = false;
    let owned: MediaStream | undefined;
    let context: AudioContext | undefined;
    let frame = 0;
    async function monitor() {
      const source = stream || await navigator.mediaDevices.getUserMedia({ audio: device ? {deviceId: {exact: device}} : true });
      if (!stream) owned = source;
      if (disposed) { owned?.getTracks().forEach(t => t.stop()); return; }
      context = new AudioContext();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(source).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      function tick() {
        analyser.getFloatTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, n) => sum + n*n, 0) / samples.length);
        if (meter.current) meter.current.value = Math.sqrt(rms);
        frame = requestAnimationFrame(tick);
      }
      tick();
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!disposed) setInputs(devices.filter(d => d.kind === 'audioinput' && d.deviceId));
    }
    setError('');
    void monitor().catch(() => {
      if (!disposed) { setError('Не удалось проверить микрофон.'); setPreview(false); }
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      owned?.getTracks().forEach(t => t.stop());
      void context?.close();
      if (meter.current) meter.current.value = 0;
    };
  }, [device, preview, stream, disabled]);

  return <div className="controls">
    <select aria-label="Микрофон" disabled={disabled} value={device} onChange={e => select(e.target.value)}>
      <option value="">Системный микрофон</option>
      {inputs.map((d,i) => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Микрофон ' + (i+1)}</option>)}
    </select>
    <button disabled={disabled} onClick={() => setPreview(!preview)}>{preview ? 'Завершить проверку' : 'Проверить микрофон'}</button>
    <meter ref={meter} aria-label="Громкость" min={0} max={1} />
    {error}
  </div>;
}
