import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import {
  autoArrangeDialogue,
  TimelineClipData,
  TimelineProjectSnapshot,
  TimelineTrackData,
} from '../services/timelineStorage';

export interface TimelineState extends TimelineProjectSnapshot {
  hydrated: boolean;
  isMasterDirty: boolean;
}

const initialState: TimelineState = {
  version: 1,
  projectName: 'Untitled Story',
  zoomPxPerSec: 45,
  autoSequence: true,
  gapSec: 0.35,
  activeTrackId: '',
  tracks: [],
  hydrated: false,
  isMasterDirty: true,
};

const timelineSlice = createSlice({
  name: 'timeline',
  initialState,
  reducers: {
    hydrateTimeline(state, action: PayloadAction<TimelineProjectSnapshot>) {
      const p = action.payload;
      state.projectName = p.projectName;
      state.zoomPxPerSec = p.zoomPxPerSec;
      state.autoSequence = p.autoSequence;
      state.gapSec = p.gapSec;
      state.tracks = p.tracks;
      state.activeTrackId =
        p.activeTrackId && p.tracks.some((t) => t.id === p.activeTrackId)
          ? p.activeTrackId
          : p.tracks[0]?.id || '';
      state.hydrated = true;
      state.isMasterDirty = true;
    },
    setProjectName(state, action: PayloadAction<string>) {
      state.projectName = action.payload.slice(0, 80);
    },
    setZoomPxPerSec(state, action: PayloadAction<number>) {
      state.zoomPxPerSec = Math.max(25, Math.min(90, Math.round(action.payload)));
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
    addTrack(state, action: PayloadAction<TimelineTrackData>) {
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
      Object.assign(track, action.payload.patch);
      if (action.payload.invalidateClips && action.payload.patch.voiceId !== undefined) {
        for (const clip of track.clips) {
          clip.voiceId = action.payload.patch.voiceId;
          clip.isSynthesized = false;
          clip.audioRev = 0;
          clip.backend = undefined;
        }
      }
      state.isMasterDirty = true;
    },
    deleteTrack(state, action: PayloadAction<string>) {
      state.tracks = state.tracks.filter((t) => t.id !== action.payload);
      if (state.activeTrackId === action.payload) {
        state.activeTrackId = state.tracks[0]?.id || '';
      }
      state.isMasterDirty = true;
    },
    addClip(state, action: PayloadAction<{ trackId: string; clip: TimelineClipData }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track) return;
      track.clips.push(action.payload.clip);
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
      }>
    ) {
      const { fromTrackId, toTrackId, clipId, text, startSec, speed } = action.payload;
      const fromTrack = state.tracks.find((t) => t.id === fromTrackId);
      if (!fromTrack) return;
      const clipIdx = fromTrack.clips.findIndex((c) => c.id === clipId);
      if (clipIdx < 0) return;
      const clip = fromTrack.clips[clipIdx];

      const movedTrack = toTrackId && toTrackId !== fromTrackId;
      const targetTrack = movedTrack
        ? state.tracks.find((t) => t.id === toTrackId) || fromTrack
        : fromTrack;

      const textChanged = text !== undefined && text !== clip.text;
      const speedChanged = speed !== undefined && Math.abs(speed - (clip.speed ?? 1.0)) > 1e-3;
      const voiceChanged = targetTrack.id !== fromTrack.id && targetTrack.voiceId !== clip.voiceId;

      if (text !== undefined) clip.text = text;
      if (startSec !== undefined) clip.startSec = Math.max(0, Math.round(startSec * 10) / 10);
      if (speed !== undefined) clip.speed = Math.max(0.5, Math.min(2.0, speed));

      if (textChanged || speedChanged || voiceChanged) {
        clip.isSynthesized = false;
        clip.audioRev = 0;
        clip.backend = undefined;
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
      if (!clip) return;
      clip.startSec = Math.max(0, Math.round(action.payload.startSec * 10) / 10);
      state.isMasterDirty = true;
    },
    markClipRendered(
      state,
      action: PayloadAction<{
        trackId: string;
        clipId: string;
        durationSec: number;
        backend?: string;
      }>
    ) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!clip) return;
      clip.durationSec = Math.max(0.3, Math.round(action.payload.durationSec * 10) / 10);
      clip.isSynthesized = true;
      clip.audioRev = (clip.audioRev ?? 0) + 1;
      if (action.payload.backend) clip.backend = action.payload.backend;
    },
    clearClipRenderedFlag(state, action: PayloadAction<{ trackId: string; clipId: string }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      const clip = track?.clips.find((c) => c.id === action.payload.clipId);
      if (!clip) return;
      clip.isSynthesized = false;
      clip.audioRev = 0;
    },
    deleteClip(state, action: PayloadAction<{ trackId: string; clipId: string }>) {
      const track = state.tracks.find((t) => t.id === action.payload.trackId);
      if (!track) return;
      track.clips = track.clips.filter((c) => c.id !== action.payload.clipId);
      state.isMasterDirty = true;
    },
    autoArrangeAllTracks(state, action: PayloadAction<{ gapSec?: number } | undefined>) {
      const gap = action.payload?.gapSec ?? state.gapSec;
      state.tracks = autoArrangeDialogue(state.tracks, gap);
      state.isMasterDirty = true;
    },
    replaceAllTracks(
      state,
      action: PayloadAction<{ tracks: TimelineTrackData[]; projectName?: string; activeTrackId?: string }>
    ) {
      state.tracks = action.payload.tracks;
      if (action.payload.projectName) state.projectName = action.payload.projectName;
      state.activeTrackId =
        action.payload.activeTrackId &&
        action.payload.tracks.some((t) => t.id === action.payload.activeTrackId)
          ? action.payload.activeTrackId
          : action.payload.tracks[0]?.id || '';
      state.isMasterDirty = true;
    },
  },
});

export const {
  hydrateTimeline,
  setProjectName,
  setZoomPxPerSec,
  setAutoSequence,
  setGapSec,
  setActiveTrackId,
  setMasterDirty,
  addTrack,
  updateTrack,
  deleteTrack,
  addClip,
  updateClip,
  moveClipStart,
  markClipRendered,
  clearClipRenderedFlag,
  deleteClip,
  autoArrangeAllTracks,
  replaceAllTracks,
} = timelineSlice.actions;

export default timelineSlice.reducer;
