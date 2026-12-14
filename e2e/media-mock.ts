import type { Page } from "@playwright/test";

type MediaMockOptions = {
  quietGain?: number;
  loudGain?: number;
};

/**
 * Replaces navigator.mediaDevices with two deterministic audio inputs. The
 * generated Web Audio stream is a real MediaStream, so MediaRecorder, the
 * analyser and the permission-free test path all exercise production code.
 */
export async function installMediaMock(page: Page, options: MediaMockOptions = {}): Promise<void> {
  await page.addInitScript(({ quietGain, loudGain }) => {
    type MockState = {
      calls: string[];
      nextGain: number | null;
      currentGain: GainNode | null;
      currentStream: MediaStream | null;
      context: AudioContext | null;
    };
    const state: MockState = {
      calls: [],
      nextGain: null,
      currentGain: null,
      currentStream: null,
      context: null,
    };
    const devices = [
      { deviceId: "builtin", kind: "audioinput", label: "Встроенный микрофон", groupId: "buddy" },
      { deviceId: "headset", kind: "audioinput", label: "Гарнитура", groupId: "buddy" },
    ];
    const makeStream = (deviceId: string): MediaStream => {
      const context = state.context ?? new AudioContext();
      state.context = context;
      void context.resume();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      gain.gain.value = state.nextGain ?? (deviceId === "headset" ? loudGain : quietGain);
      const destination = context.createMediaStreamDestination();
      oscillator.frequency.value = 220;
      oscillator.connect(gain).connect(destination);
      oscillator.start();
      state.currentGain = gain;
      state.currentStream = destination.stream;
      state.calls.push(deviceId);
      return destination.stream;
    };
    const mediaDevices = {
      async enumerateDevices() { return devices; },
      async getUserMedia(constraints: MediaStreamConstraints) {
        const audio = constraints.audio;
        const exact = typeof audio === "object" && audio !== null && "deviceId" in audio
          ? (audio.deviceId as { exact?: string } | undefined)?.exact
          : undefined;
        return makeStream(exact ?? "default");
      },
      addEventListener() {},
      removeEventListener() {},
    };
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
    Object.assign(window, {
      __buddyMicCalls: () => [...state.calls],
      __buddySetNextGain: (value: number) => { state.nextGain = value; },
      __buddySetCurrentGain: (value: number) => {
        if (state.currentGain) state.currentGain.gain.value = value;
      },
      __buddyMuteCurrent: () => {
        state.currentStream?.getAudioTracks().forEach((track) => { track.enabled = false; });
      },
    });
  }, { quietGain: options.quietGain ?? 0.02, loudGain: options.loudGain ?? 0.6 });
}

type MediaMockWindow = Window & {
  __buddyMicCalls: () => string[];
  __buddySetNextGain: (value: number) => void;
  __buddySetCurrentGain: (value: number) => void;
  __buddyMuteCurrent: () => void;
};

export async function micCalls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as MediaMockWindow).__buddyMicCalls());
}

export async function setNextGain(page: Page, value: number): Promise<void> {
  await page.evaluate((gain) => (window as unknown as MediaMockWindow).__buddySetNextGain(gain), value);
}

export async function setCurrentGain(page: Page, value: number): Promise<void> {
  await page.evaluate((gain) => (window as unknown as MediaMockWindow).__buddySetCurrentGain(gain), value);
}

export async function muteCurrent(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as MediaMockWindow).__buddyMuteCurrent());
}
