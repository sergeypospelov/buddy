'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import styles from './media-controls.module.css';

type Device = { id: string; label: string };
type Meter = { audio: AudioContext; frame: number };
type Playback = { controller: AbortController; audio?: HTMLAudioElement; url?: string };

export function useMediaControls() {
  const [devices, setDevices] = useState<Device[]>([{ id: 'default', label: 'По умолчанию' }]);
  const [deviceId, setDeviceId] = useState('default');
  const [level, setLevel] = useState(0);
  const [meterActive, setMeterActive] = useState(false);
  const [playbackId, setPlaybackId] = useState<number | null>(null);
  const [playbackError, setPlaybackError] = useState('');
  const meter = useRef<Meter | null>(null);
  const playback = useRef<Playback | null>(null);

  const refreshDevices = useCallback(async () => {
    try {
      const available = await navigator.mediaDevices?.enumerateDevices?.();
      if (!available) return;
      const inputs = available.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
      const current = [{ id: 'default', label: 'По умолчанию' }, ...inputs.map((d, index) => ({ id: d.deviceId, label: d.label || `Микрофон ${index + 1}` }))];
      setDevices(current);
      setDeviceId(id => current.some(d => d.id === id) ? id : 'default');
    } catch { /* Перечень устройств может быть недоступен до разрешения. */ }
  }, []);

  useEffect(() => {
    void refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices);
  }, [refreshDevices]);

  const openStream = async () => {
    const audio = deviceId === 'default' ? true : { deviceId: { exact: deviceId } };
    const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    void refreshDevices();
    return stream;
  };

  const revealDevices = async () => {
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      await refreshDevices();
    } catch { /* Запись покажет сообщение о разрешении, если доступ запрещён. */ }
    finally { stream?.getTracks().forEach(track => track.stop()); }
  };

  const stopMeter = useCallback(() => {
    const current = meter.current;
    meter.current = null;
    if (current) {
      cancelAnimationFrame(current.frame);
      void current.audio.close().catch(() => {});
    }
    setLevel(0);
    setMeterActive(false);
  }, []);

  const startMeter = useCallback((stream: MediaStream) => {
    stopMeter();
    try {
      const audio = new AudioContext();
      const source = audio.createMediaStreamSource(stream);
      const analyser = audio.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const track = stream.getAudioTracks()[0];
      const current: Meter = { audio, frame: 0 };
      meter.current = current;
      setMeterActive(true);
      void audio.resume().catch(() => {});
      let last = 0;
      const update = (now: number) => {
        if (meter.current !== current) return;
        if (now - last >= 65) {
          last = now;
          let value = 0;
          if (track?.enabled && !track.muted && track.readyState === 'live' && audio.state === 'running') {
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (const sample of samples) sum += sample * sample;
            const rms = Math.sqrt(sum / samples.length);
            value = rms < 0.003 ? 0 : Math.min(100, Math.round(rms * 160));
          }
          setLevel(value);
        }
        current.frame = requestAnimationFrame(update);
      };
      current.frame = requestAnimationFrame(update);
    } catch { stopMeter(); }
  }, [stopMeter]);

  const stopPlayback = useCallback(() => {
    const active = playback.current;
    playback.current = null;
    if (active) {
      active.controller.abort();
      if (active.audio) {
        active.audio.pause();
        active.audio.removeAttribute('src');
        active.audio.load();
      }
      if (active.url) URL.revokeObjectURL(active.url);
    }
    setPlaybackId(null);
    setPlaybackError('');
  }, []);

  const playMessage = async (id: number, text: string) => {
    stopPlayback();
    const current: Playback = { controller: new AbortController() };
    playback.current = current;
    setPlaybackId(id);
    try {
      const response = await fetch('/v1/speech', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }), signal: current.controller.signal,
      });
      if (!response.ok) throw new Error('speech unavailable');
      const blob = await response.blob();
      if (playback.current !== current) return;
      current.url = URL.createObjectURL(blob);
      const audio = new Audio(current.url);
      current.audio = audio;
      audio.onended = () => { if (playback.current === current) stopPlayback(); };
      audio.onerror = () => {
        if (playback.current !== current) return;
        stopPlayback();
        setPlaybackError('Не удалось воспроизвести ответ.');
      };
      await audio.play();
    } catch {
      if (playback.current !== current) return;
      stopPlayback();
      setPlaybackError('Не удалось озвучить ответ. Попробуйте ещё раз.');
    }
  };

  useEffect(() => () => { stopMeter(); stopPlayback(); }, [stopMeter, stopPlayback]);
  return { devices, deviceId, setDeviceId, level, meterActive, openStream, revealDevices, startMeter, stopMeter, playbackId, playMessage, stopPlayback, playbackError };
}

export function MicControls({ media, disabled }: { media: ReturnType<typeof useMediaControls>; disabled?: boolean }) {
  const { devices, deviceId, setDeviceId, level, meterActive, revealDevices } = media;
  const [refreshing, setRefreshing] = useState(false);
  return <div className={styles.controls}>
    <label htmlFor="microphone-select">Микрофон</label>
    <select id="microphone-select" data-testid="microphone-select" value={deviceId} disabled={disabled || refreshing} onChange={event => setDeviceId(event.target.value)}>
      {devices.map(device => <option key={device.id} value={device.id}>{device.label}</option>)}
    </select>
    <button className="text-button" type="button" disabled={disabled || refreshing} onClick={() => {
      setRefreshing(true);
      void revealDevices().finally(() => setRefreshing(false));
    }}>Обновить</button>
    <div className={styles.meter} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={level} data-active={String(meterActive)} data-testid="mic-meter">
      <div className={styles.fill} style={{ width: `${level}%` }} />
    </div>
    <span className={styles.level}>{meterActive ? `${level}%` : '—'}</span>
  </div>;
}
