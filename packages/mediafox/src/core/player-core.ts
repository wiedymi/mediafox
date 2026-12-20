import type { PlaybackController } from '../playback/controller';
import { registerPrefetchedVideoData } from '../playback/renderer';
import type { PluginManager } from '../plugins/manager';
import { getMediaDuration } from '../sources/input';
import type { PrefetchedTrackData, SourceManager } from '../sources/manager';
import type { TrackManager } from '../tracks/manager';
import type { LoadOptions, MediaInfo, MediaSource, PlayerEventMap } from '../types';
import { logger } from '../utils/logger';
import type { StateFacade } from './state-facade';
import type { TrackSwitcher } from './track-switcher';

type EmitFn = <K extends keyof PlayerEventMap>(event: K, data: PlayerEventMap[K]) => void;

export interface PlayerCoreDeps {
  state: StateFacade;
  sourceManager: SourceManager;
  trackManager: TrackManager;
  playbackController: PlaybackController;
  trackSwitcher: TrackSwitcher;
  emit: EmitFn;
  pluginManager: PluginManager;
}

export class PlayerCore {
  constructor(private readonly deps: PlayerCoreDeps) {}

  async load(source: MediaSource, options: LoadOptions = {}): Promise<void> {
    try {
      // Execute beforeLoad hooks
      const beforeResult = await this.deps.pluginManager.executeBeforeLoad(source);
      if (beforeResult?.cancel) return;
      if (beforeResult?.data !== undefined) source = beforeResult.data;

      // Reset playback controller first to stop any active playback
      await this.deps.playbackController.reset();

      // Dispose previous source
      this.deps.sourceManager.disposeCurrent();

      // Reset state (but preserve playlist if not replacing)
      const currentState = this.deps.state.getState();
      if (!options.replacePlaylist) {
        // Keep playlist state
        this.deps.state.setState({
          ...currentState,
          state: 'loading',
          currentTime: options.startTime ?? 0,
          duration: 0,
          playing: false,
          paused: true,
          ended: false,
          seeking: false,
          waiting: false,
          error: null,
          mediaInfo: null,
          videoTracks: [],
          audioTracks: [],
          subtitleTracks: [],
          selectedVideoTrack: null,
          selectedAudioTrack: null,
          selectedSubtitleTrack: null,
          buffered: [],
          canPlay: false,
          canPlayThrough: false,
        });
      } else {
        this.deps.state.reset();
        this.deps.state.updateLoadingState();
      }
      this.deps.emit('loadstart', undefined);

      // Try to use prefetched source if available, otherwise create new
      let sourceInfo = options.playlistItemId
        ? this.deps.sourceManager.promoteQueuedSource(options.playlistItemId)
        : null;

      if (!sourceInfo) {
        sourceInfo = await this.deps.sourceManager.createSource(source);
      }

      const input = sourceInfo.input;
      if (!input) throw new Error('Failed to create input from source');

      // Load tracks
      await this.deps.trackManager.initialize(input);

      const prefetchedData = sourceInfo.prefetchedData as PrefetchedTrackData | undefined;
      const videoTrack = this.deps.trackManager.getPrimaryVideoTrack();
      const audioTrack = this.deps.trackManager.getPrimaryAudioTrack();

      // Gather media info
      const [duration, format, mimeType, tags] = await Promise.all([
        getMediaDuration(input, videoTrack, audioTrack),
        input.getFormat(),
        input.getMimeType(),
        input.getMetadataTags(),
      ]);

      const mediaInfo: MediaInfo = {
        duration,
        format: format.name,
        mimeType,
        metadata: tags,
        hasVideo: this.deps.trackManager.hasVideo(),
        hasAudio: this.deps.trackManager.hasAudio(),
        hasSubtitles: this.deps.trackManager.hasSubtitles(),
      };

      // Update state
      this.deps.state.updateDuration(duration);
      this.deps.state.updateMediaInfo(mediaInfo);
      this.deps.state.updateTracks(
        this.deps.trackManager.getVideoTracks(),
        this.deps.trackManager.getAudioTracks(),
        this.deps.trackManager.getSubtitleTracks()
      );
      this.deps.playbackController.setDuration(duration);

      // Register prefetched video data for the track (will be consumed internally by renderer)
      if (
        videoTrack &&
        prefetchedData?.videoTrack === videoTrack &&
        prefetchedData.canvasSink &&
        prefetchedData?.firstFrame
      ) {
        registerPrefetchedVideoData(videoTrack, {
          canvasSink: prefetchedData.canvasSink,
          firstFrame: prefetchedData.firstFrame,
        });
      }

      let warningMessage = '';
      let videoSupported = false;
      let audioSupported = false;
      if (videoTrack || audioTrack) {
        const res = await this.deps.trackSwitcher.setupInitialTracks(videoTrack, audioTrack);
        warningMessage += res.warningMessage;
        videoSupported = res.videoSupported;
        audioSupported = res.audioSupported;
        if (!videoSupported) this.deps.trackManager.selectVideoTrack(null);
        if (!audioSupported) this.deps.trackManager.selectAudioTrack(null);
      }

      if (!videoSupported && !audioSupported) {
        if (!warningMessage) warningMessage = 'No audio or video track found.';
        throw new Error(warningMessage);
      }

      if (warningMessage && (videoSupported || audioSupported)) {
        this.deps.emit('warning', {
          type: 'codec-warning',
          message: warningMessage.trim(),
          error: undefined,
        });
      }

      // Ready state and events
      this.deps.state.updateReadyState(true, true);
      this.deps.emit('loadedmetadata', mediaInfo);
      this.deps.emit('loadeddata', undefined);
      this.deps.emit('canplay', undefined);
      this.deps.emit('canplaythrough', undefined);

      // Update playlist item duration if in a playlist
      this.updateCurrentPlaylistItemDuration(duration);

      if (duration === Infinity) {
        // Resolve the final duration when a live playlist receives EXT-X-ENDLIST.
        const tracks = [videoTrack, audioTrack].filter((track) => track !== null);
        void input
          .getDurationFromMetadata(tracks)
          .then((end) => {
            if (this.deps.sourceManager.getCurrentSource() !== sourceInfo || end === null || !Number.isFinite(end))
              return;
            this.deps.playbackController.setDuration(end);
            this.deps.state.updateDuration(end);
            this.deps.state.updateMediaInfo({ ...mediaInfo, duration: end });
            this.updateCurrentPlaylistItemDuration(end);
            this.deps.emit('durationchange', { duration: end });
          })
          .catch((error) => {
            if (!input.disposed) logger.warn('Could not read final stream duration', error);
          });
      }

      // Execute afterLoad hooks
      await this.deps.pluginManager.executeAfterLoad(mediaInfo);

      if (options.autoplay) await this.play();
      if (options.startTime !== undefined) await this.seek(options.startTime);
    } catch (error) {
      this.handleError(error as Error);
      throw error;
    }
  }

  async play(): Promise<void> {
    try {
      if (this.deps.state.getState().state === 'idle') {
        throw new Error('No media loaded');
      }

      // Execute beforePlay hooks
      const beforeResult = await this.deps.pluginManager.executeBeforePlay();
      if (beforeResult?.cancel) return;

      await this.deps.playbackController.play();
      this.deps.state.updatePlaybackState(true);
      this.deps.emit('play', undefined);
      this.deps.emit('playing', undefined);

      // Execute afterPlay hooks
      this.deps.pluginManager.executeAfterPlay();
    } catch (error) {
      this.handleError(error as Error);
      throw error;
    }
  }

  async pause(): Promise<void> {
    // Execute beforePause hooks
    const beforeResult = await this.deps.pluginManager.executeBeforePause();
    if (beforeResult?.cancel) return;

    this.deps.playbackController.pause();
    this.deps.state.updatePlaybackState(false);
    this.deps.emit('pause', undefined);

    // Execute afterPause hooks
    this.deps.pluginManager.executeAfterPause();
  }

  async seek(time: number): Promise<void> {
    try {
      const s = this.deps.state.getState();
      if (s.state === 'idle') {
        throw new Error('No media loaded');
      }

      // Execute beforeSeek hooks
      const beforeResult = await this.deps.pluginManager.executeBeforeSeek(time);
      if (beforeResult?.cancel) return;
      if (beforeResult?.data !== undefined) time = beforeResult.data;

      this.deps.state.updateSeekingState(true);
      this.deps.emit('seeking', { currentTime: time });
      await this.deps.playbackController.seek(time);
      this.deps.state.updateSeekingState(false);
      this.deps.state.updateTime(this.deps.playbackController.getCurrentTime());
      this.deps.emit('seeked', { currentTime: this.deps.playbackController.getCurrentTime() });

      // Execute afterSeek hooks
      this.deps.pluginManager.executeAfterSeek(this.deps.playbackController.getCurrentTime());
    } catch (error) {
      this.deps.state.updateSeekingState(false);
      this.handleError(error as Error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      // Execute beforeStop hooks
      const beforeResult = await this.deps.pluginManager.executeBeforeStop();
      if (beforeResult?.cancel) return;

      await this.pause();
      await this.seek(0);

      // Execute afterStop hooks
      this.deps.pluginManager.executeAfterStop();
    } catch (error) {
      this.handleError(error as Error);
      throw error;
    }
  }

  private handleError(error: Error): void {
    // Execute onError hooks
    const handled = this.deps.pluginManager.executeOnError(error);
    if (handled) return;

    this.deps.state.updateError(error);
    this.deps.emit('error', error);
    logger.error('Player error:', error);
  }

  private updateCurrentPlaylistItemDuration(duration: number): void {
    const state = this.deps.state.getState();
    const currentIndex = state.currentPlaylistIndex;
    if (currentIndex !== null && state.playlist.length > 0) {
      const playlist = [...state.playlist];
      const currentItem = playlist[currentIndex];
      if (currentItem) {
        playlist[currentIndex] = { ...currentItem, duration };
        this.deps.state.updatePlaylist(playlist, currentIndex);
      }
    }
  }
}
