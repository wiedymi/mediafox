import { expect, test } from 'bun:test';
import { HLS, type Input, type InputFormat, MP4 } from 'mediabunny';
import { TrackManager } from '../src/tracks/manager';

function setup(format: InputFormat = HLS) {
  const manager = new TrackManager();
  const input = {
    disposed: false,
    getFormat: async () => format,
  };
  const missing = new Error('missing track');
  const reads: number[] = [];
  function track(id: number) {
    return {
      id,
      input,
      hasOnlyKeyPackets: async () => false,
      getCodec: async () => {
        reads.push(id);
        if (id === 1 || id === 3) throw missing;
        return id === 2 ? 'avc' : 'aac';
      },
      getLanguageCode: async () => 'und',
      getName: async () => null,
      getCodedWidth: async () => 640,
      getCodedHeight: async () => 360,
      getRotation: async () => 0,
      getNumberOfChannels: async () => 2,
      getSampleRate: async () => 48000,
      getAverageBitrate: async () => 64000,
      canDecode: async () => true,
      canBePairedWith: (other: { id: number }) => other.id === 5,
    };
  }
  const videos = [track(1), track(2)];
  const audio = [track(3), track(4), track(5)];
  const load = () =>
    manager.initialize({
      ...input,
      getVideoTracks: async () => videos,
      getAudioTracks: async () => audio,
    } as unknown as Input);
  return { manager, videos, audio, missing, reads, load, input };
}

test('unavailable HLS alternatives do not shift the surviving track IDs or audio pairing', async () => {
  const { manager, videos, audio, load, reads } = setup();
  await load();
  expect(manager.getVideoTracks().map((t) => t.id)).toEqual(['video-2']);
  expect(manager.getAudioTracks().map((t) => t.id)).toEqual(['audio-4', 'audio-5']);
  expect(manager.getPrimaryVideoTrack()).toBe(videos[1]);
  expect(manager.getPrimaryAudioTrack()).toBe(audio[2]);
  expect(manager.getAudioTrack('audio-4')).toBe(audio[1]);
  expect(manager.selectAudioTrack('audio-3')).toBeFalse();
  expect(manager.selectVideoTrack('video-1')).toBeFalse();
  expect(reads.sort()).toEqual([1, 2, 3, 4, 5]);
});

test('a missing HLS track with no usable replacement keeps its original error', async () => {
  const { manager, videos, missing, load } = setup();
  videos[1].canDecode = async () => false;
  await expect(load()).rejects.toBe(missing);
  expect(manager.getVideoTracks()).toEqual([]);
  videos.pop();
  await expect(load()).rejects.toBe(missing);
});

test('HLS recovery requires a compatible pair when both kinds of tracks exist', async () => {
  const { manager, videos, audio, missing, load } = setup();
  const alternative = { ...videos[1], id: 6 };
  videos[1].canBePairedWith = () => false;
  await expect(load()).rejects.toBe(missing);
  videos.push(alternative);
  await load();
  expect(manager.getPrimaryVideoTrack()).toBe(alternative);
  expect(manager.getPrimaryAudioTrack()).toBe(audio[2]);
});

test('HLS recovery works with audio-only or video-only streams', async () => {
  const sound = setup();
  sound.videos.length = 0;
  await sound.load();
  expect(sound.manager.getPrimaryAudioTrack()).toBe(sound.audio[1]);
  const video = setup();
  video.audio.length = 0;
  await video.load();
  expect(video.manager.getPrimaryVideoTrack()).toBe(video.videos[1]);
});

test('ordinary file errors and disposed HLS inputs still reject the load', async () => {
  const file = setup(MP4);
  await expect(file.load()).rejects.toBe(file.missing);
  const stream = setup();
  stream.input.disposed = true;
  await expect(stream.load()).rejects.toBe(stream.missing);
});
