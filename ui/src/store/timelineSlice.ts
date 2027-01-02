import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import {
  DEFAULT_VOICE_OVER_SETTINGS,
  autoArrangeDialogue,
  clipHasAudioWindow,
  duplicateClipData,
  getClipSourceOffsetSec,
  hasUnpinnedOverlap,
  resolveAutoSequence,
  splitClipAtTime,
  trimClipWindow,
  type TimelineClipData,
  type TimelineProjectSnapshot,
  type TimelineTrackData,
  type TimelineVoiceOverSettings,
} from '../services/timelineStorage.ts';
import {
  MAX_ZOOM_PX_PER_SEC,
  MIN_ZOOM_PX_PER_SEC,
  clampClipFadeSec,
  clampClipGainDb,
  type TimelineMarkerData,
  type TimelineSnapMode,
} from '../services/timelineDaw.ts';

export type VoiceOverState = TimelineVoiceOverSettings;

export interface TimelineState extends TimelineProjectSnapshot {
  hydrated: boolean;
  isMasterDirty: boolean;
  selectedClipId: string | null;
  markers: TimelineMarkerData[];
  snapMode: TimelineSnapMode;
  loopEnabled: boolean;
  loopInSec: number | null;
  loopOutSec: number | null;
  voiceOver: VoiceOverState;
  historyPast: TimelineProjectSnapshot[];
  historyFuture: TimelineProjectSnapshot[];
}

const HISTORY_LIMIT = 50;

const initialVoiceOverState: VoiceOverState = { ...DEFAULT_VOICE_OVER_SETTINGS };

const initialState: TimelineState = {
  version: 1,
  projectName: 'Untitled Story',
  zoomPxPerSec: 45,
  autoSequence: true,
  gapSec: 0.35,
  activeTrackId: '',
  tracks: [],
  markers: [],
  snapMode: 0.1,
  loopEnabled: false,
  loopInSec: null,
  loopOutSec: null,
  hydrated: false,
  isMasterDirty: true,
  selectedClipId: null,
  voiceOver: initialVoiceOverState,
  historyPast: [],
  historyFuture: [],
};

function projectSnapshot(state: TimelineState): TimelineProjectSnapshot {
  return {
    version: 1,
    projectName: state.projectName,
    zoomPxPerSec: state.zoomPxPerSec,
    autoSequence: state.autoSequence,
    gapSec: state.gapSec,
    activeTrackId: state.activeTrackId,
    markers: state.markers.map((m) => ({ ...m })),
    tracks: state.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => ({ ...clip })),
    })),
  };
}

function pushHistory(state: TimelineState) {
  state.historyPast.push(projectSnapshot(state));
  if (state.historyPast.length > HISTORY_LIMIT) {
    state.historyPast.splice(0, state.historyPast.length - HISTORY_LIMIT);
  }
  state.historyFuture = [];
}

function applySnapshot(state: TimelineState, snapshot: TimelineProjectSnapshot) {
  state.projectName = snapshot.projectName;
  state.zoomPxPerSec = snapshot.zoomPxPerSec;
  state.autoSequence = snapshot.autoSequence;
  state.gapSec = snapshot.gapSec;
  state.markers = Array.isArray(snapshot.markers)
    ? snapshot.markers.map((m) => ({ ...m }))
    : [];
  state.tracks = snapshot.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) => ({ ...clip })),
  }));
  state.activeTrackId =
    snapshot.activeTrackId && state.tracks.some((t) => t.id === snapshot.activeTrackId)
      ? snapshot.activeTrackId
      : state.tracks[0]?.id || '';
  if (
    state.selectedClipId &&
    !state.tracks.some((t) => t.clips.some((c) => c.id === state.selectedClipId))
  ) {
    state.selectedClipId = null;
  }
  state.isMasterDirty = true;
}

const timelineSlice = createSlice({
  name: 'timeline',
  initialState,
  reducers: {
    hydrateTimeline(state, action: PayloadAction<TimelineProjectSnapshot>) {
      const p = action.payload;
      const tracks =
        p.autoSequence && hasUnpinnedOverlap(p.tracks)
          ? resolveAutoSequence(p.tracks, p.gapSec)
          : p.tracks;
      state.projectName = p.projectName;
      state.zoomPxPerSec = p.zoomPxPerSec;
      state.autoSequence = p.autoSequence;
      state.gapSec = p.gapSec;
      state.tracks = tracks;
      state.markers = Array.isArray(p.markers) ? p.markers.map((m) => ({ ...m })) : [];
      state.activeTrackId =
        p.activeTrackId && state.tracks.some((t) => t.id === p.activeTrackId)
          ? p.activeTrackId
          : state.tracks[0]?.id || '';
      if (p.voiceOver) {
        state.voiceOver = { ...DEFAULT_VOICE_OVER_SETTINGS, ...p.voiceOver };
      }
      state.hydrated = true;
      state.isMasterDirty = true;
      state.selectedClipId = null;
      state.historyPast = [];
      state.historyFuture = [];
    },
    setProjectName(state, action: PayloadAction<string>) {
      state.projectName = action.payload.slice(0, 80);
    },
    setZoomPxPerSec(state, action: PayloadAction<number>) {
      state.zoomPxPerSec = Math.max(
        MIN_ZOOM_PX_PER_SEC,
        Math.min(MAX_ZOOM_PX_PER_SEC, Math.round(action.payload))
      );
    },
    setSnapMode(state, action: PayloadAction<TimelineSnapMode>) {
      state.snapMode = action.payload;
    },
    setLoopRange(
      state,
      action: PayloadAction<{
        loopInSec?: number | null;
        loopOutSec?: number | null;
        loopEnabled?: boolean;
      }>
    ) {
      if (action.payload.loopInSec !== undefined) {
        state.loopInSec =
          action.payload.loopInSec === null
            ? null
            : Math.max(0, Math.round(action.payload.loopInSec * 20) / 20);
      }
      if (action.payload.loopOutSec !== undefined) {
        state.loopOutSec =
          action.payload.loopOutSec === null
            ? null
            : Math.max(0, Math.round(action.payload.loopOutSec * 20) / 20);
      }
      if (
        state.loopInSec !== null &&
        state.loopOutSec !== null &&
        state.loopOutSec <= state.loopInSec + 0.1
      ) {
        state.loopOutSec = Math.round((state.loopInSec + 1.0) * 20) / 20;
      }
      if (action.payload.loopEnabled !== undefined) {
        state.loopEnabled = action.payload.loopEnabled;
      }
    },
    addMarker(state, action: PayloadAction<TimelineMarkerData>) {
      pushHistory(state);
      state.markers.push({
        id: action.payload.id,
        timeSec: Math.round(Math.max(0, action.payload.timeSec) * 100) / 100,
        label: action.payload.label.trim().slice(0, 80) || 'Marker',
        ...(action.payload.color ? { color: action.payload.color } : {}),
      });
      state.markers.sort((a, b) => a.timeSec - b.timeSec);
    },
    updateMarker(
      state,
      action: PayloadAction<{ id: string; label?: string; timeSec?: number; color?: string }>
    ) {
      const marker = state.markers.find((m) => m.id === action.payload.id);
      if (!marker) return;
      pushHistory(state);
      if (action.payload.label !== undefined) {
        marker.label = action.payload.label.trim().slice(0, 80) || 'Marker';
      }
      if (action.payload.timeSec !== undefined) {
        marker.timeSec = Math.round(Math.max(0, action.payload.timeSec) * 100) / 100;
      }
      if (action.payload.color !== undefined) {
        marker.color = action.payload.color;
      }
      state.markers.sort((a, b) => a.timeSec - b.timeSec);
    },
    deleteMarker(state, action: PayloadAction<string>) {
      if (!state.markers.some((m) => m.id === action.payload)) return;
      pushHistory(state);
      state.markers = state.markers.filter((m) => m.id !== action.payload);
    },
    setClipMixProps(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        gainDb?: number;
        fadeInSec?: number;
        fadeOutSec?: number;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || !clip || track.isLocked) return;
      pushHistory(state);
      if (action.payload.gainDb !== undefined) {
        const g = clampClipGainDb(action.payload.gainDb);
        if (g === 0) delete clip.gainDb;
        else clip.gainDb = g;
      }
      if (action.payload.fadeInSec !== undefined) {
        const fi = clampClipFadeSec(action.payload.fadeInSec, clip.durationSec);
        if (fi <= 0) delete clip.fadeInSec;
        else clip.fadeInSec = fi;
      }
      if (action.payload.fadeOutSec !== undefined) {
        const fo = clampClipFadeSec(action.payload.fadeOutSec, clip.durationSec);
        if (fo <= 0) delete clip.fadeOutSec;
        else clip.fadeOutSec = fo;
      }
      state.isMasterDirty = true;
    },
    setAutoSequence(state, action: PayloadAction<boolean>) {
      state.autoSequence = action.payload;
    },
    setGapSec(state, action: PayloadAction<number>) {
      state.gapSec = Math.max(0, Math.min(5, Math.round(action.payload * 20) / 20));
    },
    setActiveTrackId(state, action: PayloadAction<string>) {
      state.activeTrackId = action.payload;
    },
    setMasterDirty(state, action: PayloadAction<boolean>) {
      state.isMasterDirty = action.payload;
    },
    setVoiceOverState(state, action: PayloadAction<Partial<VoiceOverState>>) {
      Object.assign(state.voiceOver, action.payload);
      if (
        action.payload.bgmFileName !== undefined ||
        action.payload.bgmVolume !== undefined ||
        action.payload.bgmMuted !== undefined ||
        action.payload.bgmOffsetSec !== undefined ||
        action.payload.bgmLoop !== undefined ||
        action.payload.bgmFadeInSec !== undefined ||
        action.payload.bgmFadeOutSec !== undefined ||
        action.payload.duckingEnabled !== undefined ||
        action.payload.duckDb !== undefined ||
        action.payload.targetLufs !== undefined
      ) {
        state.isMasterDirty = true;
      }
    },
    setClipFitStretch(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        fitStretch: number;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || track.isLocked || !clip) return;
      const nextStretch =
        Math.round(Math.max(0.75, Math.min(1.6, action.payload.fitStretch)) * 100) / 100;
      const baseDur =
        typeof clip.sourceDurationSec === 'number' && clip.sourceDurationSec > 0
          ? clip.sourceDurationSec
          : clip.durationSec * (clip.fitStretch ?? 1);
      pushHistory(state);
      clip.sourceDurationSec = Math.round(baseDur * 100) / 100;
      if (Math.abs(nextStretch - 1) <= 0.01) {
        delete clip.fitStretch;
        clip.durationSec = Math.max(0.3, Math.round(baseDur * 10) / 10);
      } else {
        clip.fitStretch = nextStretch;
        clip.durationSec = Math.max(0.3, Math.round((baseDur / nextStretch) * 10) / 10);
      }
      state.isMasterDirty = true;
    },
    selectClip(state, action: PayloadAction<string | null>) {
      state.selectedClipId = action.payload;
    },
    addTrack(state, action: PayloadAction<TimelineTrackData>) {
      pushHistory(state);
      state.tracks.push(action.payload);
      state.activeTrackId = action.payload.id;
      state.isMasterDirty = true;
    },
    updateTrack(
      state,
      action: PayloadAction<{
        trackId: string;
        patch: Partial<Omit<TimelineTrackData, 'id' | 'clips'>>;
        invalidateClips?: boolean;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track) return;
      pushHistory(state);
      Object.assign(track, action.payload.patch);
      if (action.payload.invalidateClips && action.payload.patch.voiceId !== undefined) {
        for (const clip of track.clips) {
          clip.voiceId = action.payload.patch.voiceId;
          clip.isSynthesized = false;
          clip.audioRev = 0;
          clip.backend = undefined;
          // A new voice re-synthesizes the full line from text; drop old cuts.
          delete clip.fitStretch;
          delete clip.sourceAudioClipId;
          delete clip.sourceOffsetSec;
          delete clip.sourceDurationSec;
        }
      }
      state.isMasterDirty = true;
    },
    deleteTrack(state, action: PayloadAction<string>) {
      if (!state.tracks.some((t) => t.id === action.payload)) return;
      pushHistory(state);
      state.tracks = state.tracks.filter((t) => t.id !== action.payload);
      if (state.activeTrackId === action.payload) {
        state.activeTrackId = state.tracks[0]?.id || '';
      }
      if (
        state.selectedClipId &&
        !state.tracks.some((t) => t.clips.some((c) => c.id === state.selectedClipId))
      ) {
        state.selectedClipId = null;
      }
      state.isMasterDirty = true;
    },
    addClip(state, action: PayloadAction<{ trackId: string; clip: TimelineClipData }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track) return;
      pushHistory(state);
      track.clips.push(action.payload.clip);
      state.selectedClipId = action.payload.clip.id;
      state.isMasterDirty = true;
    },
    updateClip(
      state,
      action: PayloadAction<{
        fromTrackId: string;
        toTrackId?: string;
        clipId: string;
        text?: string;
        startSec?: number;
        speed?: number;
        instruct?: string;
        pinStart?: boolean;
      }>
    ) {
      const { fromTrackId, toTrackId, clipId, text, startSec, speed, instruct, pinStart } =
        action.payload;
      const fromTrack = state.tracks.find((t) => t.id === fromTrackId);
      if (!fromTrack) return;
      const clipIdx = fromTrack.clips.findIndex((c) => c.id === clipId);
      if (clipIdx < 0) return;
      const clip = fromTrack.clips[clipIdx];

      const movedTrack = toTrackId && toTrackId !== fromTrackId;
      const targetTrack = movedTrack
        ? state.tracks.find((t) => t.id === toTrackId) || fromTrack
        : fromTrack;
      if (fromTrack.isLocked || targetTrack.isLocked) return;

      const textChanged = text !== undefined && text !== clip.text;
      const speedChanged = speed !== undefined && Math.abs(speed - (clip.speed ?? 1.0)) > 1e-3;
      const nextInstruct = instruct !== undefined ? instruct.trim() : undefined;
      const prevInstruct = (clip.instruct ?? '').trim();
      const instructChanged = nextInstruct !== undefined && nextInstruct !== prevInstruct;
      const voiceChanged = targetTrack.id !== fromTrack.id && targetTrack.voiceId !== clip.voiceId;
      const startChanged =
        startSec !== undefined && Math.abs(Math.round(startSec * 10) / 10 - clip.startSec) > 1e-4;
      const willChange =
        textChanged ||
        speedChanged ||
        instructChanged ||
        startChanged ||
        movedTrack ||
        Boolean(pinStart);
      if (!willChange) return;

      pushHistory(state);

      if (text !== undefined) clip.text = text;
      if (startSec !== undefined) {
        clip.startSec = Math.max(0, Math.round(startSec * 10) / 10);
      }
      if (startChanged || pinStart) clip.pinnedStart = true;
      if (speed !== undefined) clip.speed = Math.max(0.5, Math.min(2.0, speed));
      if (nextInstruct !== undefined) {
        if (nextInstruct) clip.instruct = nextInstruct;
        else delete clip.instruct;
      }

      if (textChanged || speedChanged || instructChanged || voiceChanged) {
        clip.isSynthesized = false;
        clip.audioRev = 0;
        clip.backend = undefined;
        // New synthesis produces the full line's audio; old trim windows no
        // longer apply. Text/speed/voice edits legitimately require synthesis.
        delete clip.fitStretch;
        delete clip.sourceAudioClipId;
        delete clip.sourceOffsetSec;
        delete clip.sourceDurationSec;
      }

      if (targetTrack.id !== fromTrack.id) {
        clip.voiceId = targetTrack.voiceId;
        fromTrack.clips.splice(clipIdx, 1);
        targetTrack.clips.push(clip);
      }
      state.isMasterDirty = true;
    },
    moveClipStart(
      state,
      action: PayloadAction<{ trackId: string; clipId: string; startSec: number }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || !clip || track.isLocked) return;
      // Record a single undo step when a clip first becomes manually pinned;
      // subsequent pointermove updates during the same drag stay coalesced.
      if (!clip.pinnedStart) pushHistory(state);
      clip.startSec = Math.max(0, Math.round(action.payload.startSec * 100) / 100);
      clip.pinnedStart = true;
      state.isMasterDirty = true;
    },
    moveClipToTrack(
      state,
      action: PayloadAction<{
        fromTrackId: string;
        toTrackId: string;
        clipId: string;
        startSec: number;
      }>
    ) {
      const fromTrack = state.tracks.find((t) => t.id === action.payload.fromTrackId);
      const toTrack = state.tracks.find((t) => t.id === action.payload.toTrackId);
      if (!fromTrack || !toTrack || fromTrack.isLocked || toTrack.isLocked) return;
      const idx = fromTrack.clips.findIndex((c) => c.id === action.payload.clipId);
      if (idx < 0) return;
      const clip = fromTrack.clips[idx];
      pushHistory(state);
      clip.startSec = Math.max(0, Math.round(action.payload.startSec * 100) / 100);
      clip.pinnedStart = true;
      if (toTrack.id !== fromTrack.id) {
        const voiceChanged = toTrack.voiceId !== clip.voiceId;
        clip.voiceId = toTrack.voiceId;
        if (voiceChanged) {
          clip.isSynthesized = false;
          clip.audioRev = 0;
          clip.backend = undefined;
          delete clip.fitStretch;
          delete clip.sourceAudioClipId;
          delete clip.sourceOffsetSec;
          delete clip.sourceDurationSec;
        }
        fromTrack.clips.splice(idx, 1);
        toTrack.clips.push(clip);
        state.activeTrackId = toTrack.id;
      }
      state.selectedClipId = clip.id;
      state.isMasterDirty = true;
    },
    splitClip(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        atSec: number;
        newClipId: string;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track || track.isLocked) return;
      const idx = track.clips.findIndex((c) => c.id === action.payload.clipId);
      if (idx < 0) return;
      const split = splitClipAtTime(track.clips[idx], action.payload.atSec, action.payload.newClipId);
      if (!split) return;
      pushHistory(state);
      track.clips.splice(idx, 1, split.left, split.right);
      state.selectedClipId = split.left.id;
      state.isMasterDirty = true;
    },
    trimClip(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        edge: 'start' | 'end';
        deltaSec: number;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || !clip || track.isLocked) return;
      const next = trimClipWindow(clip, action.payload.edge, action.payload.deltaSec);
      if (!next) return;
      pushHistory(state);
      track!.clips[track!.clips.findIndex((c) => c.id === action.payload.clipId)] = next;
      state.selectedClipId = next.id;
      state.isMasterDirty = true;
    },
    duplicateClip(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        newClipId: string;
        startSec?: number;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track || track.isLocked) return;
      const idx = track.clips.findIndex((c) => c.id === action.payload.clipId);
      if (idx < 0) return;
      pushHistory(state);
      const copy = duplicateClipData(track.clips[idx], action.payload.newClipId, action.payload.startSec);
      track.clips.splice(idx + 1, 0, copy);
      state.selectedClipId = copy.id;
      state.isMasterDirty = true;
    },
    markClipRendered(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        durationSec: number;
        sourceDurationSec?: number;
        backend?: string;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || track.isLocked || !clip) return;
      // Render completion is metadata, not a user edit: don't pollute undo
      // history with one entry per rendered clip during Render all / Master.
      const fullDuration = Math.max(
        0.08,
        Math.round((action.payload.sourceDurationSec ?? action.payload.durationSec) * 100) / 100
      );
      if (clipHasAudioWindow(clip)) {
        // Never clobber a split/trimmed clip's visible window when its shared
        // source blob is re-confirmed.
        clip.sourceDurationSec = Math.max(
          fullDuration,
          getClipSourceOffsetSec(clip) + clip.durationSec
        );
      } else {
        clip.durationSec = Math.max(0.3, Math.round(action.payload.durationSec * 10) / 10);
        clip.sourceDurationSec = clip.durationSec;
      }
      clip.isSynthesized = true;
      clip.audioRev = (clip.audioRev ?? 0) + 1;
      if (action.payload.backend) clip.backend = action.payload.backend;
      // Real synthesized duration often differs from the estimate. If that
      // growth made two automatically placed clips collide, resolve it while
      // leaving manually placed clips and any overlap they create untouched.
      if (state.autoSequence && hasUnpinnedOverlap(state.tracks)) {
        state.tracks = resolveAutoSequence(state.tracks, state.gapSec);
      }
      state.isMasterDirty = true;
    },
    clearClipRenderedFlag(state, action: PayloadAction<{ trackId: string; clipId: string }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || track.isLocked || !clip) return;
      clip.isSynthesized = false;
      clip.audioRev = 0;
    },
    deleteClip(state, action: PayloadAction<{ trackId: string; clipId: string }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track || track.isLocked || !track.clips.some((c) => c.id === action.payload.clipId)) return;
      pushHistory(state);
      track.clips = track.clips.filter((c) => c.id !== action.payload.clipId);
      if (state.selectedClipId === action.payload.clipId) state.selectedClipId = null;
      state.isMasterDirty = true;
    },
    rippleDeleteClip(state, action: PayloadAction<{ trackId: string; clipId: string }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const removed = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!track || track.isLocked || !removed) return;
      pushHistory(state);
      const removedStart = removed.startSec;
      const removedSpan = removed.durationSec;
      const later = track.clips
        .filter((c) => c.id !== removed.id && c.startSec > removedStart)
        .sort((a, b) => a.startSec - b.startSec);
      // Close the deleted clip's hole plus any natural gap to the very next clip.
      const shiftBy = later.length > 0 ? Math.max(removedSpan, later[0].startSec - removedStart) : removedSpan;
      track.clips = track.clips
        .filter((c) => c.id !== removed.id)
        .map((c) =>
          c.startSec > removedStart
            ? {
                ...c,
                startSec: Math.max(0, Math.round((c.startSec - shiftBy) * 100) / 100),
                pinnedStart: true,
              }
            : c
        );
      if (state.selectedClipId === action.payload.clipId) state.selectedClipId = null;
      state.isMasterDirty = true;
    },
    autoArrangeAllTracks(state, action: PayloadAction<{ gapSec?: number } | undefined>) {
      const gap = action.payload?.gapSec ?? state.gapSec;
      pushHistory(state);
      state.tracks = autoArrangeDialogue(state.tracks, gap);
      state.isMasterDirty = true;
    },
    replaceAllTracks(
      state,
      action: PayloadAction<{
        tracks: TimelineTrackData[];
        projectName?: string;
        activeTrackId?: string;
      }>
    ) {
      pushHistory(state);
      state.tracks = action.payload.tracks;
      if (action.payload.projectName) state.projectName = action.payload.projectName;
      state.activeTrackId =
        action.payload.activeTrackId &&
        action.payload.tracks.some((t) => t.id === action.payload.activeTrackId)
          ? action.payload.activeTrackId
          : action.payload.tracks[0]?.id || '';
      state.selectedClipId = null;
      state.isMasterDirty = true;
    },
    undo(state) {
      const prev = state.historyPast.pop();
      if (!prev) return;
      state.historyFuture.push(projectSnapshot(state));
      if (state.historyFuture.length > HISTORY_LIMIT) {
        state.historyFuture.splice(0, state.historyFuture.length - HISTORY_LIMIT);
      }
      applySnapshot(state, prev);
    },
    redo(state) {
      const next = state.historyFuture.pop();
      if (!next) return;
      state.historyPast.push(projectSnapshot(state));
      if (state.historyPast.length > HISTORY_LIMIT) {
        state.historyPast.splice(0, state.historyPast.length - HISTORY_LIMIT);
      }
      applySnapshot(state, next);
    },
  },
});

export const {
  hydrateTimeline,
  setProjectName,
  setZoomPxPerSec,
  setSnapMode,
  setLoopRange,
  addMarker,
  updateMarker,
  deleteMarker,
  setClipMixProps,
  setAutoSequence,
  setGapSec,
  setActiveTrackId,
  setMasterDirty,
  setVoiceOverState,
  setClipFitStretch,
  selectClip,
  addTrack,
  updateTrack,
  deleteTrack,
  addClip,
  updateClip,
  moveClipStart,
  moveClipToTrack,
  splitClip,
  trimClip,
  duplicateClip,
  markClipRendered,
  clearClipRenderedFlag,
  deleteClip,
  rippleDeleteClip,
  autoArrangeAllTracks,
  replaceAllTracks,
  undo,
  redo,
} = timelineSlice.actions;

export default timelineSlice.reducer;
