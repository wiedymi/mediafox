import { ALL_FORMATS, HLS, Input, type InputTrack, type Source } from 'mediabunny';

export function createMediaInput(source: Source): Input {
  return new Input({
    source,
    formats: ALL_FORMATS,
    // Playback and seeking use seconds from the start, even with EXT-X-PROGRAM-DATE-TIME.
    formatOptions: { hls: { offsetTimestampsByDateTime: false } },
  });
}

export async function getPlaybackVideoTracks(input: Input) {
  const tracks = await input.getVideoTracks();
  if (tracks.length < 2 || (await input.getFormat()) !== HLS) return tracks;

  // HLS I-frame playlists are for scrubbing. Keep all-keyframe media if it's the only choice.
  const keyframesOnly = await Promise.all(tracks.map((track) => track.hasOnlyKeyPackets()));
  const regular = tracks.filter((_, i) => !keyframesOnly[i]);
  return regular.length ? regular : tracks;
}

export async function getTrackDuration(track: InputTrack): Promise<number> {
  if ((await track.input.getFormat()) !== HLS) return track.computeDuration();
  // Scanning to the last packet downloads the final segment and can wait forever on live streams.
  if (await track.isLive()) return Infinity;
  const options = { skipLiveWait: true };
  return (await track.getDurationFromMetadata(options)) ?? track.computeDuration(options);
}

export async function getMediaDuration(input: Input, ...selected: (InputTrack | null)[]): Promise<number> {
  if ((await input.getFormat()) !== HLS) return input.computeDuration();
  const durations = await Promise.all(selected.map((track) => (track ? getTrackDuration(track) : 0)));
  return Math.max(0, ...durations);
}
