import { EncodedPacketSink, HLS, type InputAudioTrack, type InputVideoTrack } from 'mediabunny';
import type { PluginManager } from '../plugins/manager';
import { getTrackDuration } from '../sources/input';
import { AudioManager } from './audio';
import { VideoRenderer } from './renderer';
import type { RendererType, Rotation } from './renderers';

// Constants for timing intervals
const RENDER_INTERVAL_MS = 100; // Interval for background tab rendering
const HLS_READ_AHEAD_SECONDS = 3;
const SYNC_INTERVAL_MS = 250; // Interval for time update sync

export interface PlaybackControllerOptions {
  canvas?: HTMLCanvasElement | OffscreenCanvas;
  audioContext?: AudioContext;
  volume?: number;
  muted?: boolean;
  playbackRate?: number;
  rendererType?: RendererType;
}

export class PlaybackController {
  private videoRenderer: VideoRenderer;
  private audioManager: AudioManager;
  private playing = false;
  private currentTime = 0;
  private duration = 0;
  private playbackRate = 1;
  private animationFrameId: number | null = null;
  private lastFrameTime = 0;
  private syncIntervalId: number | null = null;
  private renderIntervalId: number | null = null;
  private isWaiting = false;
  private onTimeUpdate?: (time: number) => void;
  private onEnded?: () => void;
  private onWaiting?: () => void;
  private onPlaying?: () => void;
  private pendingSeek: Promise<void> | null = null;
  private videoPackets: EncodedPacketSink | null = null;
  private lastReadAhead = -1;

  constructor(options: PlaybackControllerOptions = {}) {
    this.videoRenderer = new VideoRenderer({
      canvas: options.canvas,
      rendererType: options.rendererType,
    });

    this.audioManager = new AudioManager({
      audioContext: options.audioContext,
      volume: options.volume,
      muted: options.muted,
    });

    this.playbackRate = options.playbackRate ?? 1;
  }

  async setVideoTrack(track: InputVideoTrack | null): Promise<void> {
    this.videoPackets = null;
    this.lastReadAhead = -1;
    if (!track) {
      this.videoRenderer.dispose();
      return;
    }

    await this.videoRenderer.setVideoTrack(track, this.getCurrentTime());
    if ((await track.input.getFormat()) === HLS) this.videoPackets = new EncodedPacketSink(track);
    const duration = await getTrackDuration(track);
    this.duration = Math.max(this.duration, duration);
  }

  /**
   * Attempt to set video track without throwing. Returns true on success.
   */
  async trySetVideoTrack(track: InputVideoTrack | null): Promise<boolean> {
    try {
      await this.setVideoTrack(track);
      return true;
    } catch {
      return false;
    }
  }

  async setAudioTrack(track: InputAudioTrack | null): Promise<void> {
    if (!track) {
      this.audioManager.dispose();
      return;
    }

    const trackDuration = await getTrackDuration(track);
    const clampedResumeTime = Math.max(0, Math.min(this.getCurrentTime(), trackDuration));

    await this.audioManager.setAudioTrack(track);
    await this.audioManager.seek(clampedResumeTime);

    if (this.playing && !this.pendingSeek) {
      await this.audioManager.play(clampedResumeTime);
    }

    this.currentTime = clampedResumeTime;
    this.duration = Math.max(this.duration, trackDuration);
  }

  /**
   * Attempt to set audio track without throwing. Returns true on success.
   */
  async trySetAudioTrack(track: InputAudioTrack | null): Promise<boolean> {
    try {
      await this.setAudioTrack(track);
      return true;
    } catch {
      return false;
    }
  }

  async setCanvas(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<void> {
    await this.videoRenderer.setCanvas(canvas);
  }

  async play(): Promise<void> {
    if (this.playing) return;

    this.playing = true;

    try {
      if (this.currentTime >= this.duration) {
        this.currentTime = 0;
        await this.videoRenderer.seek(0);
      }
      if (this.playing && !this.pendingSeek) await this.audioManager.play(this.currentTime);
    } catch (error) {
      this.pause();
      throw error;
    }

    if (!this.playing) return;
    this.lastFrameTime = performance.now();

    // Start video rendering loop
    this.startRenderLoop();

    // Start sync interval for time updates
    this.startSyncInterval();
  }

  pause(): void {
    if (!this.playing) return;

    this.currentTime = this.getCurrentTime();
    this.playing = false;

    // Clear waiting state without emitting playing event (we're pausing, not playing)
    this.isWaiting = false;

    // Pause audio
    this.audioManager.pause();

    // Stop render loop
    this.stopRenderLoop();

    // Stop sync interval
    this.stopSyncInterval();
  }

  async seek(time: number): Promise<void> {
    const clampedTime = Math.max(0, Math.min(time, this.duration));
    this.audioManager.pause();
    this.currentTime = clampedTime;
    // A new seek closes the previous iterator without waiting for network data.
    const seek = this.videoRenderer.seek(clampedTime);
    this.pendingSeek = seek;
    this.onTimeUpdate?.(clampedTime);
    try {
      await seek;
      if (this.pendingSeek !== seek) return;
      if (this.playing) await this.audioManager.play(clampedTime);
      else await this.audioManager.seek(clampedTime);
    } finally {
      if (this.pendingSeek === seek) {
        this.lastFrameTime = performance.now();
        this.pendingSeek = null;
      }
    }
  }

  private startRenderLoop(): void {
    if (this.animationFrameId !== null || this.renderIntervalId !== null) {
      // Already running
      return;
    }

    const render = (requestNextFrame = true) => {
      if (!this.playing) return;

      const now = performance.now();
      if (!this.pendingSeek) {
        const delta = this.isWaiting ? 0 : ((now - this.lastFrameTime) / 1000) * this.playbackRate;
        const time = this.audioManager.isPlaying() ? this.audioManager.getCurrentTime() : this.currentTime + delta;
        // Warm Mediabunny's segment cache without decoding extra frames or fetching other variants.
        const second = Math.floor(time);
        if (this.videoPackets && second !== this.lastReadAhead && second + HLS_READ_AHEAD_SECONDS < this.duration) {
          this.lastReadAhead = second;
          void this.videoPackets.getKeyPacket(second + HLS_READ_AHEAD_SECONDS, { skipLiveWait: true }).catch(() => {
            // The normal decoder path handles retries and errors.
          });
        }
        const { isStarving } = this.videoRenderer.updateFrame(time);
        if (isStarving) {
          // Hold at the end of the last frame. Stop only this player's scheduled audio.
          const frame = this.videoRenderer.getCurrentFrame();
          if (frame) this.currentTime = Math.max(this.currentTime, frame.timestamp + frame.duration);
          this.audioManager.pause();
        } else {
          this.currentTime = time;
          if (this.isWaiting && !this.audioManager.isPlaying()) void this.audioManager.play(time);
        }

        if (this.currentTime >= this.duration) {
          this.handleEnded();
          return;
        }

        const waiting = isStarving || this.audioManager.isBuffering();
        if (waiting !== this.isWaiting) {
          this.isWaiting = waiting;
          if (waiting) this.onWaiting?.();
          else this.onPlaying?.();
        }
      }
      this.lastFrameTime = now;

      // Schedule next frame
      if (requestNextFrame) {
        this.animationFrameId = requestAnimationFrame(() => render());
      }
    };

    // Start the render loop
    this.animationFrameId = requestAnimationFrame(() => render());

    // Also call render on an interval to ensure updates even when tab is not visible
    if (this.renderIntervalId === null) {
      this.renderIntervalId = window.setInterval(() => render(false), RENDER_INTERVAL_MS);
    }
  }

  private stopRenderLoop(): void {
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    if (this.renderIntervalId !== null) {
      clearInterval(this.renderIntervalId);
      this.renderIntervalId = null;
    }
  }

  private startSyncInterval(): void {
    if (this.syncIntervalId !== null) return;
    // Sync for time updates
    this.syncIntervalId = window.setInterval(() => {
      if (this.playing && this.onTimeUpdate) {
        this.onTimeUpdate(this.currentTime);
      }
    }, SYNC_INTERVAL_MS);
  }

  private stopSyncInterval(): void {
    if (this.syncIntervalId !== null) {
      clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
  }

  private handleEnded(): void {
    this.pause();
    this.currentTime = this.duration;

    if (this.onEnded) {
      this.onEnded();
    }
  }

  getCurrentTime(): number {
    if (this.playing && !this.pendingSeek && this.audioManager.isPlaying()) {
      return this.audioManager.getCurrentTime();
    }
    return this.currentTime;
  }

  getDuration(): number {
    return this.duration;
  }

  setDuration(duration: number): void {
    this.duration = duration;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  setVolume(volume: number): void {
    this.audioManager.setVolume(volume);
  }

  getVolume(): number {
    return this.audioManager.getVolume();
  }

  setMuted(muted: boolean): void {
    this.audioManager.setMuted(muted);
  }

  isMuted(): boolean {
    return this.audioManager.isMuted();
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.25, Math.min(4, rate));
    if (this.playbackRate === clamped) {
      return;
    }

    this.playbackRate = clamped;
    this.audioManager.setPlaybackRate(clamped);

    // Reset manual timer to avoid jumps when running without audio
    this.lastFrameTime = performance.now();
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  setTimeUpdateCallback(callback: (time: number) => void): void {
    this.onTimeUpdate = callback;
  }

  setEndedCallback(callback: () => void): void {
    this.onEnded = callback;
  }

  setWaitingCallback(callback: () => void): void {
    this.onWaiting = callback;
  }

  setPlayingCallback(callback: () => void): void {
    this.onPlaying = callback;
  }

  isBuffering(): boolean {
    return this.isWaiting;
  }

  async screenshot(options?: { format?: 'png' | 'jpeg' | 'webp'; quality?: number }): Promise<Blob | null> {
    return this.videoRenderer.screenshot(this.currentTime, options);
  }

  getVideoRenderer(): VideoRenderer {
    return this.videoRenderer;
  }

  getAudioManager(): AudioManager {
    return this.audioManager;
  }

  async switchRenderer(type: RendererType): Promise<void> {
    await this.videoRenderer.switchRenderer(type);
  }

  getRendererType(): RendererType {
    return this.videoRenderer.getRendererType();
  }

  updateCanvasDimensions(): void {
    this.videoRenderer.updateCanvasDimensions();
  }

  setRendererChangeCallback(callback: (type: RendererType) => void): void {
    this.videoRenderer.setRendererChangeCallback(callback);
  }

  setRendererFallbackCallback(callback: (from: RendererType, to: RendererType) => void): void {
    this.videoRenderer.setRendererFallbackCallback(callback);
  }

  setRotationChangeCallback(
    callback: (rotation: Rotation, displaySize: { width: number; height: number }) => void
  ): void {
    this.videoRenderer.setRotationChangeCallback(callback);
  }

  setRotation(rotation: Rotation): void {
    this.videoRenderer.setRotation(rotation);
  }

  getRotation(): Rotation {
    return this.videoRenderer.getRotation();
  }

  getDisplaySize(): { width: number; height: number } {
    return this.videoRenderer.getDisplaySize();
  }

  setPluginManager(pluginManager: PluginManager): void {
    this.videoRenderer.setPluginManager(pluginManager);
    this.audioManager.setPluginManager(pluginManager);
  }

  getCanvas(): HTMLCanvasElement | OffscreenCanvas | null {
    return this.videoRenderer.getCanvas();
  }

  refreshOverlays(): void {
    this.videoRenderer.refreshOverlays();
  }

  /**
   * Rebuild the audio graph with current plugin hooks.
   * Call this after installing/uninstalling audio plugins.
   */
  rebuildAudioGraph(): void {
    this.audioManager.rebuildAudioGraph();
  }

  async reset(): Promise<void> {
    // Stop playback completely
    this.pause();

    // Clear any pending animation frames/intervals first
    this.stopRenderLoop();
    this.stopSyncInterval();

    // Reset time to beginning
    this.currentTime = 0;
    this.duration = 0;
    this.pendingSeek = null;
    this.videoPackets = null;

    // Clear iterators to stop in-flight async operations before input is disposed
    await Promise.all([this.videoRenderer.clearIterators(), this.audioManager.clearIterators()]);

    // Reset playback rate to default
    this.playbackRate = 1;
    this.lastFrameTime = 0;
  }

  dispose(): void {
    this.pause();
    this.pendingSeek = null;
    this.videoPackets = null;
    this.videoRenderer.dispose();
    this.audioManager.dispose();
    this.onTimeUpdate = undefined;
    this.onEnded = undefined;
    this.onWaiting = undefined;
    this.onPlaying = undefined;
  }

  destroy(): void {
    this.dispose();
    this.audioManager.destroy();
  }
}
