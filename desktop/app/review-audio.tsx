import { useEffect, useRef, useState } from 'react';

type Interval = { startMs: number; endMs: number };
type TextRange = { start: number; end: number };
type TranscriptWord = { textStart: number; textEnd: number; interval?: Interval; uncertain?: boolean };
export type RecordedTurn = { text: string; audio: Blob; words: TranscriptWord[] };
export type ReviewAudioReference = { turn: number; text?: TextRange };
export type ReviewClip = ReviewAudioReference & { id: string; interval?: Interval };

export function wordsInRange(turn: RecordedTurn, range?: TextRange) {
  return range ? turn.words.filter((word) => word.textStart < range.end && word.textEnd > range.start) : [];
}

export function clipInterval(words: TranscriptWord[], range?: TextRange): Interval | undefined {
  const first = words[0];
  const last = words.at(-1);
  if (!range || !first?.interval || !last?.interval ||
      first.textStart !== range.start || last.textEnd !== range.end) return;
  let previousEnd = 0;
  for (const word of words) {
    if (!word.interval || word.interval.startMs < previousEnd || word.interval.endMs <= word.interval.startMs) return;
    previousEnd = word.interval.endMs;
  }
  return { startMs: first.interval.startMs, endMs: last.interval.endMs };
}

export function highlightText(text: string, range?: TextRange) {
  if (!range) return text;
  const characters = Array.from(text);
  return <>
    {characters.slice(0, range.start).join('')}
    <mark>{characters.slice(range.start, range.end).join('')}</mark>
    {characters.slice(range.end).join('')}
  </>;
}

export function useReviewAudio() {
  const [selected, setSelected] = useState<ReviewClip>();
  const [playing, setPlaying] = useState<ReviewClip>();
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<string>();
  const context = useRef<AudioContext | null>(null);
  const attempt = useRef(0);
  const release = useRef<(() => void) | null>(null);

  const stop = () => {
    attempt.current++;
    release.current?.();
    release.current = null;
    setPlaying(undefined);
  };

  const reset = () => {
    stop();
    setSelected(undefined);
    setUnavailable(new Set());
    setFailed(undefined);
  };

  useEffect(() => () => {
    attempt.current++;
    release.current?.();
    void context.current?.close();
    context.current = null;
  }, []);

  const play = async (clip: ReviewClip, audio: Blob) => {
    stop();
    const request = attempt.current;
    setSelected(clip);
    setFailed(undefined);

    const ended = () => {
      if (request === attempt.current) stop();
    };
    try {
      if (clip.interval) {
        const player = context.current ??= new AudioContext();
        await player.resume();
        const buffer = await player.decodeAudioData(await audio.arrayBuffer());
        if (request !== attempt.current) return;
        const offset = clip.interval.startMs / 1000;
        const end = clip.interval.endMs / 1000;
        if (offset < 0 || offset >= end || end > buffer.duration) throw new RangeError();

        const source = player.createBufferSource();
        source.buffer = buffer;
        source.connect(player.destination);
        source.onended = ended;
        source.start(0, offset, end - offset);
        release.current = () => {
          source.onended = null;
          source.stop();
          source.disconnect();
        };
        setPlaying(clip);
      } else {
        const url = URL.createObjectURL(audio);
        const player = new Audio(url);
        player.onended = ended;
        player.onplaying = () => {
          if (request === attempt.current) setPlaying(clip);
        };
        player.onerror = () => {
          if (request !== attempt.current) return;
          stop();
          setFailed(clip.id);
        };
        release.current = () => {
          player.onended = null;
          player.onplaying = null;
          player.onerror = null;
          player.pause();
          player.removeAttribute('src');
          player.load();
          URL.revokeObjectURL(url);
        };
        await player.play();
      }
    } catch {
      if (request !== attempt.current) return;
      stop();
      if (clip.interval) {
        setSelected(undefined);
        setUnavailable((previous) => new Set(previous).add(clip.id));
      } else {
        setFailed(clip.id);
      }
    }
  };

  return { selected, playing, unavailable, failed, play, stop, reset };
}
