import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import {
  type AudioBufferSink,
  CanvasSink,
  InputVideoTrack,
  type WrappedAudioBuffer,
  type WrappedCanvas,
} from 'mediabunny';
import { PlaybackController } from '../src/playback/controller';

function delayPacket() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const frame = (timestamp: number, duration: number): WrappedCanvas => ({
  canvas: { width: 320, height: 180 } as HTMLCanvasElement,
  timestamp,
  duration,
});
const packet = (timestamp: number, duration: number): WrappedAudioBuffer => ({
  buffer: { duration } as AudioBuffer,
  timestamp,
  duration,
});

// Use the same deterministic clock for the browser's animation loop and audio output.
let player: PlaybackController;
let tick: (seconds: number) => void;
let restore: () => void;
let starts: number[];
let events: string[];
beforeEach(() => {
  starts = [];
  events = [];
  let render: FrameRequestCallback;
  const context = {
    currentTime: 0,
    createGain: () => ({ gain: {}, connect() {} }),
    createBufferSource: () => ({
      playbackRate: { setValueAtTime() {} },
      connect() {},
      start(time: number) {
        starts.push(time);
      },
      stop() {},
    }),
  };
  const now = spyOn(performance, 'now').mockImplementation(() => context.currentTime * 1000);
  const previous = {
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  Object.assign(globalThis, {
    window: globalThis,
    requestAnimationFrame(callback: FrameRequestCallback) {
      render = callback;
      return 1;
    },
    cancelAnimationFrame() {},
  });
  restore = () => {
    now.mockRestore();
    Object.assign(globalThis, previous);
  };
  tick = (seconds) => {
    context.currentTime = seconds;
    render(seconds * 1000);
  };
  player = new PlaybackController({ audioContext: context as unknown as AudioContext });
  player.setDuration(1);
  player.setWaitingCallback(() => events.push('waiting'));
  player.setPlayingCallback(() => events.push('playing'));
  player.setEndedCallback(() => events.push('ended'));
});
afterEach(() => {
  player.dispose();
  restore();
});

function audio(buffers: AudioBufferSink['buffers']) {
  Object.assign(player.getAudioManager(), { bufferSink: { buffers } });
}

function video(canvases: CanvasSink['canvases']) {
  Object.assign(player.getVideoRenderer(), { canvasSink: { canvases } });
  return player.seek(0);
}

test('audio-only playback holds for the first packet and a mid-stream gap, then reaches the end', async () => {
  const first = delayPacket();
  const second = delayPacket();
  audio(async function* () {
    await first.pending;
    yield packet(0, 0.5);
    await second.pending;
    yield packet(0.5, 0.5);
  });
  await player.play();
  tick(3);
  expect(player.getCurrentTime()).toBe(0);
  first.release();
  await flush();
  tick(3.25);
  expect(player.getCurrentTime()).toBe(0.25);
  tick(6);
  expect(player.getCurrentTime()).toBe(0.5);
  second.release();
  await flush();
  tick(6.25);
  expect(player.getCurrentTime()).toBe(0.75);
  expect(starts).toEqual([3, 6]);
  tick(6.5);
  expect(events).toEqual(['waiting', 'playing', 'waiting', 'playing', 'ended']);
});

test('video-only playback waits for one frame read, then finishes when the iterator ends', async () => {
  const next = delayPacket();
  let reads = 0;
  await video(async function* () {
    yield frame(0, 0.25);
    await next.pending;
    reads++;
    yield frame(0.25, 0.5);
    reads++;
    yield frame(0.75, 0.25);
  });
  await player.play();
  tick(0.125);
  expect(events).toEqual([]);
  tick(0.375);
  tick(4);
  expect(player.getCurrentTime()).toBe(0.25);
  next.release();
  await flush();
  expect(reads).toBe(1);
  tick(4.25);
  await flush();
  tick(4.75);
  await flush();
  tick(5);
  expect(events).toEqual(['waiting', 'playing', 'ended']);
});

test('a video stall stops audio and resumes both tracks at the same position', async () => {
  const next = delayPacket();
  const offsets: number[] = [];
  audio(async function* (time = 0) {
    offsets.push(time);
    yield packet(time, 1 - time);
  });
  await video(async function* () {
    yield frame(0, 0.25);
    await next.pending;
    yield frame(0.25, 0.75);
  });
  await player.play();
  await flush();
  tick(0.25);
  tick(3);
  expect(player.getCurrentTime()).toBe(0.25);
  expect(player.getAudioManager().isPlaying()).toBe(false);
  next.release();
  await flush();
  tick(3.25);
  await flush();
  tick(3.5);
  expect(offsets).toEqual([0, 0.25]);
  expect(player.getCurrentTime()).toBe(0.5);
  tick(4);
  expect(events).toEqual(['waiting', 'playing', 'ended']);
});

test('seeking past pending audio and video ignores the old reads', async () => {
  const old = delayPacket();
  audio(async function* (time = 0) {
    if (time === 0) await old.pending;
    yield packet(time, 1 - time);
  });
  await video(async function* (time) {
    if (time === 0) {
      yield frame(0, 0.25);
      await old.pending;
      yield frame(0.25, 0.25);
    } else {
      yield frame(0.5, 0.5);
    }
  });
  await player.play();
  tick(0.25);
  const seek = player.seek(0.5);
  await flush();
  const sought = player.getVideoRenderer().getCurrentFrame()?.timestamp;
  old.release();
  await seek;
  await flush();
  tick(0.5);
  expect(sought).toBe(0.5);
  expect(player.getCurrentTime()).toBe(0.75);
  expect(starts).toEqual([0.25]);
  tick(0.75);
  expect(events).toEqual(['waiting', 'playing', 'ended']);
});

test('a new seek can finish before the first frame of a stalled seek arrives', async () => {
  const delayed = delayPacket();
  const first = video(async function* (time = 0) {
    if (time === 0) await delayed.pending;
    yield frame(time, 1 - time);
  });
  await player.seek(0.5);
  const sought = player.getVideoRenderer().getCurrentFrame()?.timestamp;
  delayed.release();
  await first;
  expect(sought).toBe(0.5);
  expect(player.getVideoRenderer().getCurrentFrame()?.timestamp).toBe(0.5);
});

test('pausing during audio startup prevents late output and replay can continue at double speed', async () => {
  const pending = delayPacket();
  const context = player.getAudioManager().getAudioContext();
  Object.assign(context, {
    state: 'suspended',
    async resume() {
      await pending.pending;
      Object.assign(context, { state: 'running' });
    },
  });
  audio(async function* () {
    yield packet(0, 0.5);
  });
  const starting = player.play();
  player.pause();
  pending.release();
  await starting;
  await flush();
  expect(starts).toEqual([]);
  player.setPlaybackRate(2);
  await player.play();
  await flush();
  tick(0.375);
  expect(player.getCurrentTime()).toBe(0.75);
  tick(0.5);
  expect(events).toEqual(['ended']);
});

test('initial track setup propagates first-frame failures, while an exhausted track can finish', async () => {
  const track: InputVideoTrack = Object.assign(Object.create(InputVideoTrack.prototype), {
    getCodec: async () => 'avc',
    canDecode: async () => true,
    getDisplayWidth: async () => 320,
    getDisplayHeight: async () => 180,
  });
  const read = spyOn(CanvasSink.prototype, 'canvases').mockImplementation(async function* () {
    yield await Promise.reject(new Error('Decoder failed'));
  });
  try {
    await expect(player.getVideoRenderer().setVideoTrack(track)).rejects.toThrow('Decoder failed');
  } finally {
    read.mockRestore();
  }
  await video(async function* () {
    yield* [];
  });
  await player.play();
  tick(1);
  expect(events).toEqual(['ended']);
});
