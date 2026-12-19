import { env, pipeline } from '@huggingface/transformers';

type Pipeline = (audio: Float32Array, options?: Record<string, unknown>) => Promise<{ text?: string }>;
type WorkerMessage = { type: 'start' | 'finish' | 'cancel'; session: number } | { type: 'audio'; session: number; samples: Float32Array };
type Outgoing = { type: 'loading' | 'ready' | 'partial' | 'final' | 'error'; session: number; text?: string; progress?: number };

const workerScope = self as unknown as {
  postMessage(message: Outgoing): void;
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null;
};
const modelId = 'onnx-community/whisper-tiny.en';
const partialIntervalSamples = 16_000;
let recognizer: Promise<Pipeline> | null = null;
let buffers: Float32Array[] = [];
let sampleCount = 0;
let lastPartialSampleCount = 0;
let partialRunning: Promise<void> | null = null;
let cancelled = false;
let finishing = false;
let activeSession = 0;

function send(message: Omit<Outgoing, 'session'>, session = activeSession): void {
  workerScope.postMessage({ ...message, session });
}

function sessionIsActive(session: number): boolean {
  return session === activeSession && !cancelled;
}

env.allowRemoteModels = true;
env.allowLocalModels = false;

function loadRecognizer(): Promise<Pipeline> {
  if (!recognizer) {
    send({ type: 'loading' });
    recognizer = pipeline('automatic-speech-recognition', modelId, {
      dtype: 'q8',
      progress_callback: (event: { status?: string; progress?: number }) => {
        if (event.status === 'progress' && typeof event.progress === 'number') {
          send({ type: 'loading', progress: Math.round(event.progress) });
        }
      },
    }) as Promise<Pipeline>;
    recognizer.then(() => send({ type: 'ready' })).catch(() => { recognizer = null; });
  }
  return recognizer;
}

function audioSnapshot(): Float32Array {
  const result = new Float32Array(sampleCount);
  let offset = 0;
  for (const buffer of buffers) {
    result.set(buffer, offset);
    offset += buffer.length;
  }
  return result;
}

async function recognizePartial(): Promise<void> {
  if (partialRunning || finishing || cancelled || sampleCount < partialIntervalSamples || sampleCount - lastPartialSampleCount < partialIntervalSamples) return;
  const session = activeSession;
  partialRunning = (async () => {
    try {
      const transcribe = await loadRecognizer();
      if (!sessionIsActive(session)) return;
      const snapshot = audioSnapshot();
      lastPartialSampleCount = snapshot.length;
      const result = await transcribe(snapshot, { chunk_length_s: 30, stride_length_s: 5 });
      const text = result.text?.trim();
      if (sessionIsActive(session) && text) send({ type: 'partial', text }, session);
    } catch {
      if (sessionIsActive(session)) send({ type: 'error', text: 'Не удалось загрузить локальную модель распознавания.' }, session);
    }
  })().finally(() => {
    if (activeSession !== session) return;
    partialRunning = null;
    if (!finishing && sampleCount - lastPartialSampleCount >= partialIntervalSamples) void recognizePartial();
  });
  await partialRunning;
}

async function finish(): Promise<void> {
  if (finishing || cancelled) return;
  const session = activeSession;
  finishing = true;
  try {
    const activePartial = partialRunning;
    if (activePartial) await activePartial;
    const transcribe = await loadRecognizer();
    if (!sessionIsActive(session)) return;
    const result = await transcribe(audioSnapshot(), { chunk_length_s: 30, stride_length_s: 5 });
    const text = result.text?.trim() ?? '';
    if (sessionIsActive(session)) send({ type: 'final', text }, session);
  } catch {
    if (sessionIsActive(session)) send({ type: 'error', text: 'Не удалось завершить распознавание. Проверьте, что модель загружена, и попробуйте ещё раз.' }, session);
  } finally {
    if (activeSession === session) {
      buffers = [];
      sampleCount = 0;
      lastPartialSampleCount = 0;
    }
  }
}

workerScope.onmessage = (event) => {
  const message = event.data;
  if (message.type === 'start') {
    activeSession = message.session;
    buffers = [];
    sampleCount = 0;
    lastPartialSampleCount = 0;
    partialRunning = null;
    cancelled = false;
    finishing = false;
    void loadRecognizer().catch(() => {
      if (sessionIsActive(message.session)) send({ type: 'error', text: 'Не удалось загрузить модель. Для первого запуска нужно подключение к интернету.' }, message.session);
    });
    return;
  }
  if (message.type === 'audio') {
    if (!sessionIsActive(message.session) || finishing || message.samples.length === 0) return;
    const samples = new Float32Array(message.samples);
    buffers.push(samples);
    sampleCount += samples.length;
    if (sampleCount - lastPartialSampleCount >= partialIntervalSamples) void recognizePartial();
    return;
  }
  if (message.type === 'finish') {
    if (!sessionIsActive(message.session)) return;
    void finish();
    return;
  }
  if (!sessionIsActive(message.session)) return;
  cancelled = true;
  buffers = [];
  sampleCount = 0;
};
