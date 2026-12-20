import { HLS, type Input, type InputAudioTrack, type InputTrack, type InputVideoTrack } from 'mediabunny';

import { getPlaybackVideoTracks } from '../sources/input';
import type { AudioTrackInfo, SubtitleTrackInfo, VideoTrackInfo } from '../types';

import type { SubtitleTrackRegistration, SubtitleTrackResource, TrackManagerState, TrackSelectionEvent } from './types';

async function packetStats(track: InputTrack) {
  // Sampling every HLS variant downloads media that the viewer may never play.
  if ((await track.input.getFormat()) === HLS) {
    return { bitrate: (await track.getAverageBitrate()) ?? (await track.getBitrate()) ?? 0, frameRate: 0 };
  }
  try {
    const stats = await track.computePacketStats(100);
    return { bitrate: stats.averageBitrate, frameRate: stats.averagePacketRate };
  } catch {
    return { bitrate: 0, frameRate: 0 };
  }
}

async function videoInfo(track: InputVideoTrack): Promise<VideoTrackInfo> {
  return {
    id: `video-${track.id}`,
    codec: await track.getCodec(),
    language: await track.getLanguageCode(),
    name: await track.getName(),
    width: await track.getCodedWidth(),
    height: await track.getCodedHeight(),
    rotation: await track.getRotation(),
    ...(await packetStats(track)),
    selected: false,
    decodable: await track.canDecode(),
  };
}

async function audioInfo(track: InputAudioTrack): Promise<AudioTrackInfo> {
  return {
    id: `audio-${track.id}`,
    codec: await track.getCodec(),
    language: await track.getLanguageCode(),
    name: await track.getName(),
    channels: await track.getNumberOfChannels(),
    sampleRate: await track.getSampleRate(),
    bitrate: (await packetStats(track)).bitrate,
    selected: false,
    decodable: await track.canDecode(),
  };
}

async function inspectTracks<T extends InputTrack, I extends VideoTrackInfo | AudioTrackInfo>(
  tracks: T[],
  inspect: (track: T) => Promise<I>,
  hls: boolean
) {
  const probes = tracks.map(async (track) => ({ track, info: await inspect(track) }));
  if (!hls || tracks.length < 2) return { entries: await Promise.all(probes) };

  // A master playlist can advertise an unavailable rendition. Keep each result with its original track.
  const results = await Promise.allSettled(probes);
  const entries = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure && (tracks[0].input.disposed || !entries.some(({ info }) => info.decodable))) throw failure.reason;
  return { entries, failure };
}

export class TrackManager {
  private videoTracks: Map<string, InputVideoTrack> = new Map();
  private audioTracks: Map<string, InputAudioTrack> = new Map();
  private videoTrackInfos: VideoTrackInfo[] = [];
  private audioTrackInfos: AudioTrackInfo[] = [];
  private subtitleTrackInfos: SubtitleTrackInfo[] = [];
  private subtitleProviders: Map<string, SubtitleTrackRegistration[]> = new Map();
  private subtitleTrackResolvers: Map<string, () => Promise<SubtitleTrackResource>> = new Map();
  private selectedVideoTrack: string | null = null;
  private selectedAudioTrack: string | null = null;
  private selectedSubtitleTrack: string | null = null;
  private onTrackChange?: (event: TrackSelectionEvent) => void;

  async initialize(input: Input): Promise<void> {
    // Clear old tracks before loading new ones
    this.videoTracks.clear();
    this.audioTracks.clear();
    this.videoTrackInfos = [];
    this.audioTrackInfos = [];
    this.selectedVideoTrack = null;
    this.selectedAudioTrack = null;

    const [videos, audio, format] = await Promise.all([
      getPlaybackVideoTracks(input),
      input.getAudioTracks(),
      input.getFormat(),
    ]);
    const [videoTracks, audioTracks] = await Promise.all([
      inspectTracks(videos, videoInfo, format === HLS),
      inspectTracks(audio, audioInfo, format === HLS),
    ]);

    const failure = videoTracks.failure ?? audioTracks.failure;
    const firstAudio = (video?: InputVideoTrack) =>
      audioTracks.entries.find(({ track, info }) => info.decodable && (!video || video.canBePairedWith(track)));
    const requirePair = !!failure && videos.length > 0 && audio.length > 0;
    const video = videoTracks.entries.find(({ track, info }) => info.decodable && (!requirePair || firstAudio(track)));
    if (requirePair && !video) throw failure.reason;
    const sound = firstAudio(video?.track);

    for (const { info, track } of videoTracks.entries) {
      this.videoTracks.set(info.id, track);
      this.videoTrackInfos.push(info);
    }
    for (const { info, track } of audioTracks.entries) {
      this.audioTracks.set(info.id, track);
      this.audioTrackInfos.push(info);
    }
    if (video) this.selectVideoTrack(video.info.id);
    if (sound) this.selectAudioTrack(sound.info.id);
  }

  getVideoTracks(): VideoTrackInfo[] {
    return [...this.videoTrackInfos];
  }

  getAudioTracks(): AudioTrackInfo[] {
    return [...this.audioTrackInfos];
  }

  getSubtitleTracks(): SubtitleTrackInfo[] {
    return [...this.subtitleTrackInfos];
  }

  getVideoTrack(id: string | null): InputVideoTrack | null {
    return id === null ? null : (this.videoTracks.get(id) ?? null);
  }

  getAudioTrack(id: string | null): InputAudioTrack | null {
    return id === null ? null : (this.audioTracks.get(id) ?? null);
  }

  getSelectedVideoTrack(): InputVideoTrack | null {
    return this.getVideoTrack(this.selectedVideoTrack);
  }

  getSelectedAudioTrack(): InputAudioTrack | null {
    return this.getAudioTrack(this.selectedAudioTrack);
  }

  getSelectedVideoTrackInfo(): VideoTrackInfo | null {
    if (!this.selectedVideoTrack) return null;
    return this.videoTrackInfos.find((t) => t.id === this.selectedVideoTrack) ?? null;
  }

  getSelectedAudioTrackInfo(): AudioTrackInfo | null {
    if (!this.selectedAudioTrack) return null;
    return this.audioTrackInfos.find((t) => t.id === this.selectedAudioTrack) ?? null;
  }

  getSelectedSubtitleTrackInfo(): SubtitleTrackInfo | null {
    if (!this.selectedSubtitleTrack) return null;
    return this.subtitleTrackInfos.find((t) => t.id === this.selectedSubtitleTrack) ?? null;
  }

  selectVideoTrack(trackId: string | null): boolean {
    if (trackId === this.selectedVideoTrack) return true;

    if (trackId && !this.videoTracks.has(trackId)) {
      return false;
    }

    const previousId = this.selectedVideoTrack;

    // Update selection state
    this.videoTrackInfos.forEach((track) => {
      track.selected = track.id === trackId;
    });

    this.selectedVideoTrack = trackId;

    // Notify change
    if (this.onTrackChange) {
      this.onTrackChange({
        type: 'video',
        previousTrackId: previousId,
        newTrackId: trackId,
      });
    }

    return true;
  }

  selectAudioTrack(trackId: string | null): boolean {
    if (trackId === this.selectedAudioTrack) return true;

    if (trackId && !this.audioTracks.has(trackId)) {
      return false;
    }

    const previousId = this.selectedAudioTrack;

    // Update selection state
    this.audioTrackInfos.forEach((track) => {
      track.selected = track.id === trackId;
    });

    this.selectedAudioTrack = trackId;

    // Notify change
    if (this.onTrackChange) {
      this.onTrackChange({
        type: 'audio',
        previousTrackId: previousId,
        newTrackId: trackId,
      });
    }

    return true;
  }

  selectSubtitleTrack(trackId: string | null): boolean {
    if (trackId === this.selectedSubtitleTrack) return true;

    if (trackId && !this.subtitleTrackResolvers.has(trackId)) {
      return false;
    }

    const previousId = this.selectedSubtitleTrack;

    // Update selection state
    this.subtitleTrackInfos.forEach((track) => {
      track.selected = track.id === trackId;
    });

    this.selectedSubtitleTrack = trackId;

    // Notify change
    if (this.onTrackChange) {
      this.onTrackChange({
        type: 'subtitle',
        previousTrackId: previousId,
        newTrackId: trackId,
      });
    }

    return true;
  }

  registerSubtitleTracks(sourceId: string, entries: SubtitleTrackRegistration[]): void {
    this.subtitleProviders.set(sourceId, entries);
    this.rebuildSubtitleTracks();
  }

  unregisterSubtitleTracks(sourceId: string): void {
    if (!this.subtitleProviders.delete(sourceId)) {
      return;
    }
    this.rebuildSubtitleTracks();
  }

  async getSubtitleTrackResource(trackId: string | null): Promise<SubtitleTrackResource | null> {
    if (!trackId) return null;
    const resolver = this.subtitleTrackResolvers.get(trackId);
    if (!resolver) return null;
    return resolver();
  }

  private rebuildSubtitleTracks(): void {
    const previousSelected = this.selectedSubtitleTrack;

    this.subtitleTrackInfos = [];
    this.subtitleTrackResolvers.clear();

    for (const entries of this.subtitleProviders.values()) {
      for (const entry of entries) {
        const info: SubtitleTrackInfo = {
          ...entry.info,
          selected: false,
        };
        this.subtitleTrackInfos.push(info);
        this.subtitleTrackResolvers.set(info.id, entry.resolver);
      }
    }

    let nextSelected = previousSelected;
    if (!nextSelected || !this.subtitleTrackResolvers.has(nextSelected)) {
      nextSelected = this.subtitleTrackInfos[0]?.id ?? null;
    }

    this.selectedSubtitleTrack = nextSelected;
    this.subtitleTrackInfos.forEach((track) => {
      track.selected = track.id === this.selectedSubtitleTrack;
    });

    if (previousSelected !== this.selectedSubtitleTrack && this.onTrackChange) {
      this.onTrackChange({
        type: 'subtitle',
        previousTrackId: previousSelected,
        newTrackId: this.selectedSubtitleTrack,
      });
    }
  }

  setTrackChangeListener(listener: (event: TrackSelectionEvent) => void): void {
    this.onTrackChange = listener;
  }

  getState(): TrackManagerState {
    return {
      videoTracks: this.getVideoTracks(),
      audioTracks: this.getAudioTracks(),
      subtitleTracks: this.getSubtitleTracks(),
      selectedVideoTrack: this.selectedVideoTrack,
      selectedAudioTrack: this.selectedAudioTrack,
      selectedSubtitleTrack: this.selectedSubtitleTrack,
    };
  }

  getPrimaryVideoTrack(): InputVideoTrack | null {
    if (this.videoTracks.size === 0) return null;
    return this.selectedVideoTrack
      ? (this.videoTracks.get(this.selectedVideoTrack) ?? null)
      : (this.videoTracks.values().next().value ?? null);
  }

  getPrimaryAudioTrack(): InputAudioTrack | null {
    if (this.audioTracks.size === 0) return null;
    return this.selectedAudioTrack
      ? (this.audioTracks.get(this.selectedAudioTrack) ?? null)
      : (this.audioTracks.values().next().value ?? null);
  }

  hasVideo(): boolean {
    return this.videoTrackInfos.length > 0;
  }

  hasAudio(): boolean {
    return this.audioTrackInfos.length > 0;
  }

  hasSubtitles(): boolean {
    return this.subtitleTrackInfos.length > 0;
  }

  dispose(): void {
    this.videoTracks.clear();
    this.audioTracks.clear();
    this.videoTrackInfos = [];
    this.audioTrackInfos = [];
    this.subtitleTrackInfos = [];
    this.subtitleProviders.clear();
    this.subtitleTrackResolvers.clear();
    this.selectedVideoTrack = null;
    this.selectedAudioTrack = null;
    this.selectedSubtitleTrack = null;
    this.onTrackChange = undefined;
  }

  // Replace an audio track (by original input track id) with a new InputAudioTrack
  async replaceAudioTrackByInputId(originalInputId: number, newTrack: InputAudioTrack): Promise<void> {
    // Find map key for original track
    let key: string | null = null;
    for (const [k, t] of this.audioTracks.entries()) {
      if (t.id === originalInputId) {
        key = k;
        break;
      }
    }
    if (!key) return;

    // Update map
    this.audioTracks.set(key, newTrack);

    // Update info
    const idx = this.audioTrackInfos.findIndex((i) => i.id === key);
    if (idx !== -1) {
      const { id, selected, name, language } = this.audioTrackInfos[idx];
      this.audioTrackInfos[idx] = { ...(await audioInfo(newTrack)), id, selected, name, language };
    }
  }

  // Replace a video track (by original input track id) with a new InputVideoTrack
  async replaceVideoTrackByInputId(originalInputId: number, newTrack: InputVideoTrack): Promise<void> {
    let key: string | null = null;
    for (const [k, t] of this.videoTracks.entries()) {
      if (t.id === originalInputId) {
        key = k;
        break;
      }
    }
    if (!key) return;

    this.videoTracks.set(key, newTrack);

    const idx = this.videoTrackInfos.findIndex((i) => i.id === key);
    if (idx !== -1) {
      const { id, selected, name, language } = this.videoTrackInfos[idx];
      this.videoTrackInfos[idx] = { ...(await videoInfo(newTrack)), id, selected, name, language };
    }
  }
}
