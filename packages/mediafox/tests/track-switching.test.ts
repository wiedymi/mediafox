import { expect, test } from 'bun:test';
import type { Input, InputAudioTrack } from 'mediabunny';
import { TrackSwitcher, type TrackSwitcherDeps } from '../src/core/track-switcher';
import { Store } from '../src/state/store';

function setup() {
  const previous = { canDecode: async () => true };
  const target = { canDecode: async () => true };
  let selected: string | null = 'previous';
  let input: Input | null = null;
  const tracks = new Map([
    ['previous', previous],
    ['target', target],
  ]);
  const activations: unknown[] = [];
  const warnings: unknown[] = [];
  const broken = new Set<unknown>();
  const switcher = new TrackSwitcher({
    trackManager: {
      getSelectedAudioTrack: () => (selected ? tracks.get(selected) : null),
      getAudioTrack: (id: string | null) => (id ? tracks.get(id) : null),
      selectAudioTrack: (id: string | null) => {
        selected = id;
      },
    } as unknown as TrackSwitcherDeps['trackManager'],
    playbackController: {
      async trySetAudioTrack(track: InputAudioTrack | null) {
        activations.push(track);
        return !broken.has(track);
      },
    } as TrackSwitcherDeps['playbackController'],
    getCurrentInput: () => input,
    emit: (name, data) => {
      if (name === 'warning') warnings.push(data);
    },
  });
  return {
    previous,
    target,
    switcher,
    broken,
    activations,
    warnings,
    selection: () => selected,
    replaceSource: () => {
      input = {} as Input;
    },
  };
}

test('unsupported and invalid tracks leave the decoder and selection alone', async () => {
  const t = setup();
  await expect(t.switcher.selectAudioTrack('missing')).rejects.toThrow('Invalid audio track');
  t.target.canDecode = async () => false;
  await expect(t.switcher.selectAudioTrack('target')).rejects.toThrow('Unsupported audio codec');
  expect(t.warnings).toHaveLength(1);
  expect(t.activations).toEqual([]);
  expect(t.selection()).toBe('previous');
});

test('failed activation restores the decoder and a later retry succeeds', async () => {
  const t = setup();
  t.broken.add(t.target);
  await expect(t.switcher.selectAudioTrack('target')).rejects.toThrow('Could not load');
  expect(t.activations).toEqual([t.target, t.previous]);
  expect(t.selection()).toBe('previous');
  t.broken.clear();
  await t.switcher.selectAudioTrack('target');
  expect(t.selection()).toBe('target');
  await t.switcher.selectAudioTrack(null);
  expect(t.selection()).toBeNull();
});

test('a failed restore clears the selection', async () => {
  const t = setup();
  t.broken.add(t.target).add(t.previous);
  await expect(t.switcher.selectAudioTrack('target')).rejects.toThrow('Could not load');
  expect(t.activations).toEqual([t.target, t.previous, null]);
  expect(t.selection()).toBeNull();
});

test('a replaced source cancels an outstanding capability check', async () => {
  const t = setup();
  t.target.canDecode = async () => {
    t.replaceSource();
    return true;
  };
  await t.switcher.selectAudioTrack('target');
  expect(t.activations).toEqual([]);
});

test('pause clears a stale buffering flag', async () => {
  const store = new Store();
  store.updatePlaybackState(true);
  store.updateWaitingState(true);
  await Promise.resolve();
  expect(store.getState().waiting).toBe(true);
  store.updatePlaybackState(false);
  await Promise.resolve();
  expect(store.getState().waiting).toBe(false);
});
