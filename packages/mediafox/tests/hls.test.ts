import { afterAll, expect, test } from 'bun:test';
import { HLS } from 'mediabunny';
import { getMediaDuration, getPlaybackVideoTracks, getTrackDuration } from '../src/sources/input';
import { SourceManager } from '../src/sources/manager';
import { Store } from '../src/state/store';

// One silent AAC-LC frame, 44.1 kHz stereo, with an ADTS header.
const frame = [0xff, 0xf1, 0x50, 0x80, 0x01, 0xbf, 0xfc, 0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c];
const segment = new Uint8Array(Array.from({ length: 43 }, () => frame).flat());
const playlist = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z
#EXTINF:1,
one.aac
#EXTINF:1,
two.aac
#EXTINF:1,
three.aac
`;
const requests: string[] = [];
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path === '/video.m3u8')
      return new Response(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=850000,CODECS="avc1.4d401e",RESOLUTION=640x360
normal.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,CODECS="avc1.4d401e",RESOLUTION=640x360,URI="thumbs.m3u8"
`);
    if (path === '/normal.m3u8' || path === '/thumbs.m3u8') return new Response(`${playlist}#EXT-X-ENDLIST\n`);
    if (path === '/master.m3u8')
      return new Response(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
audio/vod.m3u8
`);
    if (path === '/audio/vod.m3u8') return new Response(`${playlist}#EXT-X-ENDLIST\n`);
    if (path === '/audio/live.m3u8') return new Response(playlist);
    if (/^\/audio\/(one|two|three)\.aac$/.test(path)) return new Response(segment);
    return new Response(null, { status: 404 });
  },
});
afterAll(() => server.stop(true));

test('HLS resolves child playlists and segments relative to each playlist and keeps time relative to zero', async () => {
  const sources = new SourceManager();
  try {
    const { input } = await sources.createSource(new URL('/master.m3u8', server.url));
    if (!input) throw new Error('Missing test input');
    expect(await input.getFormat()).toBe(HLS);
    const [track] = await input.getAudioTracks();
    expect(await track.getCodec()).toBe('aac');
    expect(await getMediaDuration(input, null, track)).toBeCloseTo(3, 2);
    expect(await track.getFirstTimestamp()).toBeCloseTo(0, 2);
    expect(requests).toContain('/audio/one.aac');
    expect(requests).not.toContain('/audio/three.aac');
  } finally {
    sources.dispose();
  }
});

test('HLS load does not wait for a live playlist to end', async () => {
  const sources = new SourceManager();
  try {
    const { input } = await sources.createSource(new URL('/audio/live.m3u8', server.url));
    if (!input) throw new Error('Missing test input');
    const [track] = await input.getAudioTracks();
    expect(await getTrackDuration(track)).toBe(Infinity);
  } finally {
    sources.dispose();
  }
});

test('ADTS files still use the actual packet duration', async () => {
  const sources = new SourceManager();
  try {
    const { input } = await sources.createSource(segment);
    if (!input) throw new Error('Missing test input');
    const [track] = await input.getAudioTracks();
    expect(await getTrackDuration(track)).toBeCloseTo((43 * 1024) / 44100, 5);
    expect(await getPlaybackVideoTracks(input)).toEqual([]);
  } finally {
    sources.dispose();
  }
});

test('HLS thumbnail streams do not appear as duplicate playback qualities', async () => {
  const sources = new SourceManager();
  try {
    const { input } = await sources.createSource(new URL('/video.m3u8', server.url));
    if (!input) throw new Error('Missing test input');
    expect(await input.getVideoTracks()).toHaveLength(2);
    const tracks = await getPlaybackVideoTracks(input);
    expect(tracks).toHaveLength(1);
    expect(await tracks[0].getBitrate()).toBe(850000);
  } finally {
    sources.dispose();
  }
});

test('live state follows duration when a stream ends or its playlist is cleared', async () => {
  const store = new Store();
  store.updateDuration(Infinity);
  await Promise.resolve();
  expect(store.getState().isLive).toBe(true);
  store.updateDuration(120);
  await Promise.resolve();
  expect(store.getState().isLive).toBe(false);
  store.updateDuration(Infinity);
  await Promise.resolve();
  store.clearPlaylist();
  await Promise.resolve();
  expect(store.getState().isLive).toBe(false);
});
