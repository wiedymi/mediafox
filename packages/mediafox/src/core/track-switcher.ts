import type { InputAudioTrack, InputVideoTrack } from 'mediabunny';
import type { PlaybackController } from '../playback/controller';
import type { TrackManager } from '../tracks/manager';
import type { PlayerEventMap } from '../types';
import { KeyedLock } from '../utils/async-lock';
import { logger } from '../utils/logger';

type EmitFn = <K extends keyof PlayerEventMap>(event: K, data: PlayerEventMap[K]) => void;

export interface TrackSwitcherDeps {
  trackManager: TrackManager;
  playbackController: PlaybackController;
  emit: EmitFn;
  getCurrentInput: () => import('mediabunny').Input | null;
}

export class TrackSwitcher {
  private deps: TrackSwitcherDeps;
  private locks = new KeyedLock();

  constructor(deps: TrackSwitcherDeps) {
    this.deps = deps;
  }

  async setupInitialTracks(
    videoTrack: InputVideoTrack | null,
    audioTrack: InputAudioTrack | null
  ): Promise<{ videoSupported: boolean; audioSupported: boolean; warningMessage: string }> {
    let videoSupported = false;
    let audioSupported = false;
    let warningMessage = '';

    if (videoTrack) {
      try {
        videoSupported = await this.locks.run('video', async () => {
          if (await videoTrack.canDecode()) {
            return await this.deps.playbackController.trySetVideoTrack(videoTrack);
          }
          return false;
        });
        if (!videoSupported) warningMessage += 'Unsupported video codec. ';
      } catch (error) {
        warningMessage += 'Failed to set up video track. ';
        logger.warn('Video track error:', error);
      }
    }

    if (audioTrack) {
      try {
        audioSupported = await this.locks.run('audio', async () => {
          if (await audioTrack.canDecode()) {
            return await this.deps.playbackController.trySetAudioTrack(audioTrack);
          }
          return false;
        });
        if (!audioSupported) warningMessage += 'Unsupported audio codec. ';
      } catch (error) {
        warningMessage += 'Failed to set up audio track. ';
        logger.warn('Audio track error:', error);
      }
    }

    if (!videoSupported && !audioSupported && !warningMessage) {
      warningMessage = 'No audio or video track found.';
    }

    return { videoSupported, audioSupported, warningMessage };
  }

  selectVideoTrack(id: string | null): Promise<void> {
    const { trackManager, playbackController } = this.deps;
    return this.switchTrack(
      'video',
      id,
      trackManager.getVideoTrack(id),
      () => trackManager.getSelectedVideoTrack(),
      (track) => playbackController.trySetVideoTrack(track),
      (selection) => trackManager.selectVideoTrack(selection)
    );
  }

  selectAudioTrack(id: string | null): Promise<void> {
    const { trackManager, playbackController } = this.deps;
    return this.switchTrack(
      'audio',
      id,
      trackManager.getAudioTrack(id),
      () => trackManager.getSelectedAudioTrack(),
      (track) => playbackController.trySetAudioTrack(track),
      (selection) => trackManager.selectAudioTrack(selection)
    );
  }

  private async switchTrack<T extends InputVideoTrack | InputAudioTrack>(
    kind: 'audio' | 'video',
    id: string | null,
    target: T | null,
    current: () => T | null,
    activate: (track: T | null) => Promise<boolean>,
    select: (id: string | null) => void
  ): Promise<void> {
    if (id !== null && !target) throw new Error(`Invalid ${kind} track ID: ${id}`);
    const input = this.deps.getCurrentInput();
    await this.locks.run(kind, async () => {
      if (this.deps.getCurrentInput() !== input) return;
      const previous = current();
      if (previous === target) return;
      const supported = !target || (await target.canDecode());
      if (this.deps.getCurrentInput() !== input) return;
      if (!supported) {
        const message = `Unsupported ${kind} codec`;
        this.deps.emit('warning', { type: `${kind}-codec-unsupported`, message });
        throw new Error(message);
      }

      // Don't publish a selection until the new decoder and its media are ready.
      const ok = await activate(target);
      if (this.deps.getCurrentInput() !== input) return;
      if (!ok) {
        const restored = await activate(previous);
        if (this.deps.getCurrentInput() !== input) return;
        if (!restored) {
          await activate(null);
          if (this.deps.getCurrentInput() === input) select(null);
        }
        throw new Error(`Could not load ${kind} track`);
      }
      select(id);
    });
  }
}
