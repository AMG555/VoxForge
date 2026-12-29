import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Play,
  Pause,
  Plus,
  Trash2,
  Download,
  RotateCcw,
  Clock,
  Layers,
  Edit3,
  Check,
  X,
  FileText,
  Sparkles,
  FolderOpen,
  Save,
  AlignLeft,
  AlertTriangle,
  Globe,
  Undo2,
  Redo2,
  Loader2,
  Scissors,
  Copy,
  CopyPlus,
  ClipboardPaste,
  Film,
} from 'lucide-react';
import { Voice } from '../../types';
import { api, isAbortError } from '../../services/api';
import { getEngineBackendDisplayName } from '../../services/engineMetadata';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { useAppDispatch, useAppSelector } from '../../store';
import { ConsentModal } from '../common/ConsentModal';
import { GenerationProgress } from '../common/GenerationProgress';
import {
  acknowledgeEdgeCloud,
  hasEdgeCloudAcknowledgment,
  timelineProgressPercent,
  type TimelineProgressMode,
  type TimelineProgressStage,
} from '../../utils/studioHelpers';
import {
  addClip,
  addTrack,
  autoArrangeAllTracks,
  clearClipRenderedFlag,
  deleteClip,
  deleteTrack,
  duplicateClip,
  hydrateTimeline,
  markClipRendered,
  moveClipStart,
  redo,
  replaceAllTracks,
  selectClip,
  setActiveTrackId,
  setAutoSequence,
  setClipFitStretch,
  setGapSec,
  setMasterDirty,
  setProjectName,
  setVoiceOverState,
  setZoomPxPerSec,
  splitClip,
  trimClip,
  undo,
  updateClip,
  updateTrack,
} from '../../store/timelineSlice';
import {
  buildDemoTimelineTracks,
  clipAudioFingerprint,
  clipHasAudioWindow,
  computeNextClipStart,
  computeTimelineRenderFingerprint,
  cycleTimelineColor,
  deserializeTimelineProject,
  estimateClipDurationSec,
  findOverlapConflicts,
  getCachedClipAudioBlob,
  getCachedMasterAudioBlob,
  getClipAudioSourceId,
  getClipSourceDurationSec,
  getClipSourceOffsetSec,
  loadAllClipAudioBlobs,
  loadClipAudioBlob,
  loadMasterAudioBlob,
  loadTimelineProjectFromStorage,
  parseDialogueScript,
  pickReadyDefaultVoice,
  pickTimelineColor,
  saveClipAudioBlob,
  saveMasterAudioBlob,
  saveBedAudioBlob,
  loadBedAudioBlob,
  getCachedBedAudioBlob,
  deleteBedAudioBlob,
  saveTimelineProjectToStorage,
  serializeTimelineProject,
  slicePeakEnvelope,
  splitClipAtTime,
  trimClipWindow,
  TimelineClipData,
  TimelineTrackData,
} from '../../services/timelineStorage';
import {
  PARALINGUISTIC_TAG_CHIPS,
  TIMELINE_TAG_SUGGESTIONS,
  applyCueSuggestionAtCaret,
  filterCueTagSuggestions,
  findOpenCueTagQuery,
} from '../../utils/paralinguisticTags';
import {
  CueTaggedText,
  TimelineCueChipRow,
  TimelineTagSuggestions,
} from './TimelineCueControls';
import { VoiceOverPanel } from './VoiceOverPanel';
import { BgmTimelineTrack } from './BgmTimelineTrack';
import { VideoFilmstripTrack } from './VideoFilmstripTrack';
import {
  buildSrtFromTracks,
  buildVttFromTracks,
  computeBgmEnvelope,
  computeCueFit,
  computeLocalStretchFit,
  parseSubtitleFile,
  type TimeRange,
} from '../../services/subtitleService';
import {
  applyLoudnessTarget,
  computeWaveformPeaksFromChannel,
  encodeMonoPcm16Wav,
  encodeStereoPcm16Wav,
  wsolaTimeStretch,
} from '../../services/audioStretch';
import {
  StudioAudioDeck,
  StudioFader,
  StudioSelect,
  StudioSelectOption,
  VuMeter,
} from '../common/StudioControls';
import {
  decodePeakEnvelope,
  formatTimecode,
  generateCryptoSafeId,
  insertTagAtSelection,
} from '../../utils/voiceHelpers';
import { sortVoicesFavoritesFirst } from '../../utils/voiceFavorites';

interface MultiTrackTimelineProps {
  voices: Voice[];
}

interface TimelineRenderProgress {
  mode: TimelineProgressMode;
  stage: TimelineProgressStage;
  done: number;
  total: number;
  itemLabel?: string;
}

const CONSOLE_WIDTH_PX = 272;

function clipWaveformCacheKey(
  clip: Pick<TimelineClipData, 'id' | 'sourceAudioClipId' | 'text' | 'voiceId' | 'speed'>
): string {
  return `${getClipAudioSourceId(clip)}::${clipAudioFingerprint(clip)}`;
}

/** Find the freshest copy of a clip across all current tracks. */
function findCurrentClip(
  tracks: TimelineTrackData[],
  clipId: string
): { track: TimelineTrackData; clip: TimelineClipData } | null {
  for (const track of tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return { track, clip };
  }
  return null;
}

/** Current caret/selection for an input, falling back to the last known range. */
function readInputSelection(
  el: HTMLInputElement | null,
  stored: { start: number; end: number } | null,
  textLength: number
): { start: number; end: number } {
  const clamp = (value: number) => Math.max(0, Math.min(textLength, value));
  if (el) {
    if (el.selectionStart !== null && el.selectionEnd !== null) {
      return { start: clamp(el.selectionStart), end: clamp(el.selectionEnd) };
    }
  }
  if (stored) {
    return { start: clamp(stored.start), end: clamp(stored.end) };
  }
  return { start: textLength, end: textLength };
}

/**
 * Complete an open `[` cue query when the caret sits in one; otherwise insert
 * the chip tag at the current selection with clean spacing.
 */
function applyTimelineTag(
  text: string,
  tag: string,
  selection: { start: number; end: number } | null
): { text: string; cursor: number } {
  const start = selection
    ? Math.max(0, Math.min(text.length, Math.min(selection.start, selection.end)))
    : text.length;
  const end = selection
    ? Math.max(start, Math.min(text.length, Math.max(selection.start, selection.end)))
    : text.length;
  if (start === end && findOpenCueTagQuery(text, start)) {
    return applyCueSuggestionAtCaret(text, tag, start);
  }
  return insertTagAtSelection(text, tag, { start, end });
}

function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numOfChan = buffer.numberOfChannels;
  const length = buffer.length * numOfChan * 2 + 44;
  const outBuffer = new ArrayBuffer(length);
  const view = new DataView(outBuffer);
  const channels: Float32Array[] = [];
  const sampleRate = buffer.sampleRate;
  let offset = 0;
  let pos = 0;

  function setUint16(data: number) {
    view.setUint16(pos, data, true);
    pos += 2;
  }
  function setUint32(data: number) {
    view.setUint32(pos, data, true);
    pos += 4;
  }

  setUint32(0x46464952); // "RIFF"
  setUint32(length - 8);
  setUint32(0x45564157); // "WAVE"
  setUint32(0x20746d66); // "fmt "
  setUint32(16);
  setUint16(1);
  setUint16(numOfChan);
  setUint32(sampleRate);
  setUint32(sampleRate * 2 * numOfChan);
  setUint16(numOfChan * 2);
  setUint16(16);
  setUint32(0x61746164); // "data"
  setUint32(length - pos - 4);

  for (let i = 0; i < numOfChan; i++) {
    channels.push(buffer.getChannelData(i));
  }

  while (offset < buffer.length) {
    for (let i = 0; i < numOfChan; i++) {
      let sample = Math.max(-1, Math.min(1, channels[i][offset]));
      sample = (sample < 0 ? sample * 32768 : sample * 32767) | 0;
      view.setInt16(pos, sample, true);
      pos += 2;
    }
    offset++;
  }

  return new Blob([outBuffer], { type: 'audio/wav' });
}

/** Decode a rendered clip blob and return only its non-destructive edit window. */
async function extractClipWindowBlob(
  blob: Blob,
  offsetSec: number,
  durationSec: number
): Promise<Blob> {
  const safeOffset = Math.max(0, offsetSec);
  const safeDuration = Math.max(0.05, durationSec);
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (!OfflineCtx) return blob;
  const ctx = new OfflineCtx(1, 1, 24000);
  const decoded = await ctx.decodeAudioData((await blob.arrayBuffer()).slice(0));
  const sampleRate = decoded.sampleRate;
  const startFrame = Math.max(0, Math.min(decoded.length, Math.round(safeOffset * sampleRate)));
  const endFrame = Math.max(
    startFrame + 1,
    Math.min(decoded.length, Math.round((safeOffset + safeDuration) * sampleRate))
  );
  if (startFrame <= 0 && endFrame >= decoded.length) return blob;
  const frameCount = endFrame - startFrame;
  const sliced = ctx.createBuffer(decoded.numberOfChannels, frameCount, sampleRate);
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const source = decoded.getChannelData(ch);
    sliced.copyToChannel(source.subarray(startFrame, endFrame), ch);
  }
  return audioBufferToWav(sliced);
}

function sanitizeFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'voxforge_story';
}

export const MultiTrackTimeline: React.FC<MultiTrackTimelineProps> = ({ voices }) => {
  const dispatch = useAppDispatch();
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const isSimpleMode = uiMode === 'simple';
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const {
    projectName,
    zoomPxPerSec,
    autoSequence,
    gapSec,
    activeTrackId,
    tracks,
    hydrated,
    isMasterDirty,
    selectedClipId,
    voiceOver,
    historyPast,
    historyFuture,
  } = useAppSelector((s) => s.timeline);

  const usableVoices = useMemo(
    () => voices.filter((v) => v.engine_id !== 'mock-tts'),
    [voices]
  );
  const voicePool = usableVoices.length > 0 ? usableVoices : voices;
  const voiceById = useMemo(() => new Map(voices.map((v) => [v.id, v])), [voices]);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [isRenderingMaster, setIsRenderingMaster] = useState<boolean>(false);
  const [renderProgress, setRenderProgress] = useState<TimelineRenderProgress | null>(null);
  const [renderElapsedSecs, setRenderElapsedSecs] = useState<number>(0);

  useEffect(() => {
    if (!isRenderingMaster) return;
    setRenderElapsedSecs(0);
    const timer = window.setInterval(() => setRenderElapsedSecs((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [isRenderingMaster]);
  const [masterAudioUrl, setMasterAudioUrl] = useState<string | null>(null);
  const masterBlobRef = useRef<Blob | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [ffmpegAvailable, setFfmpegAvailable] = useState<boolean | null>(null);
  const [isExportingMp4, setIsExportingMp4] = useState<boolean>(false);
  const [mp4Progress, setMp4Progress] = useState<{
    stage: 'uploading' | 'muxing';
    percent: number;
  } | null>(null);
  const [includeSubtitles, setIncludeSubtitles] = useState<boolean>(true);
  const mp4AbortRef = useRef<AbortController | null>(null);
  const [isExportingStem, setIsExportingStem] = useState<'vo' | 'bgm' | null>(null);
  const [bgmDurationSec, setBgmDurationSec] = useState<number | null>(null);
  const [bgmPeaks, setBgmPeaks] = useState<number[]>([]);
  const [bgmRevision, setBgmRevision] = useState<number>(0);
  const [isLiveBgmPreviewing, setIsLiveBgmPreviewing] = useState<boolean>(false);
  const liveBgmRef = useRef<{
    ctx: AudioContext;
    source: AudioBufferSourceNode;
    rafId: number;
  } | null>(null);

  const stopLiveBgmPreview = useCallback(() => {
    const active = liveBgmRef.current;
    if (!active) return;
    liveBgmRef.current = null;
    window.cancelAnimationFrame(active.rafId);
    try {
      active.source.stop();
    } catch {
      // Ignore already-stopped source nodes.
    }
    active.ctx.close().catch(() => {});
    if (isMountedRef.current) setIsLiveBgmPreviewing(false);
  }, []);

  useEffect(() => stopLiveBgmPreview, [stopLiveBgmPreview]);

  const voiceOverMixKey = useMemo(
    () =>
      JSON.stringify({
        bgm: !voiceOver.bgmMuted ? voiceOver.bgmFileName : null,
        vol: Math.round(voiceOver.bgmVolume * 100) / 100,
        off: Math.round(voiceOver.bgmOffsetSec * 10) / 10,
        loop: voiceOver.bgmLoop,
        fi: Math.round(voiceOver.bgmFadeInSec * 10) / 10,
        fo: Math.round(voiceOver.bgmFadeOutSec * 10) / 10,
        duck: voiceOver.duckingEnabled ? voiceOver.duckDb : null,
        lufs: voiceOver.targetLufs,
      }),
    [voiceOver]
  );

  // Restore persisted BGM waveform peaks & duration from IndexedDB on reload.
  useEffect(() => {
    if (!hydrated || !voiceOver.bgmFileName) {
      setBgmDurationSec(null);
      setBgmPeaks([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const blob = getCachedBedAudioBlob() || (await loadBedAudioBlob());
      if (cancelled || !blob) return;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      try {
        const raw = await blob.arrayBuffer();
        const decoded = await ctx.decodeAudioData(raw.slice(0));
        if (cancelled) return;
        setBgmDurationSec(decoded.duration);
        setBgmPeaks(computeWaveformPeaksFromChannel(decoded.getChannelData(0), 140));
      } catch (err) {
        console.warn('Failed to decode persisted music bed for waveform:', err);
      } finally {
        ctx.close().catch(() => {});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, voiceOver.bgmFileName, bgmRevision]);

  const activeVoiceRanges = useMemo<TimeRange[]>(() => {
    const anySoloed = tracks.some((t) => t.isSoloed);
    return tracks
      .filter((t) => (anySoloed ? t.isSoloed && !t.isMuted : !t.isMuted))
      .flatMap((t) =>
        t.clips.map((c) => ({
          startSec: c.startSec,
          endSec: c.startSec + c.durationSec,
        }))
      );
  }, [tracks]);

  useEffect(() => {
    if (!voiceOver.panelOpen || ffmpegAvailable !== null) return;
    let active = true;
    api
      .getRuntimeStatus()
      .then((res) => {
        if (active) setFfmpegAvailable(Boolean(res.ffmpeg_available));
      })
      .catch(() => {
        if (active) setFfmpegAvailable(false);
      });
    return () => {
      active = false;
    };
  }, [voiceOver.panelOpen, ffmpegAvailable]);

  useEffect(() => {
    return () => {
      if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    };
  }, [videoPreviewUrl]);

  const overrunCount = useMemo(() => {
    let count = 0;
    for (const t of tracks) {
      for (const c of t.clips) {
        if (!c.targetDurationSec) continue;
        const baseDur =
          typeof c.sourceDurationSec === 'number' &&
          c.sourceDurationSec > 0 &&
          !getClipSourceOffsetSec(c)
            ? c.sourceDurationSec
            : c.durationSec * (c.fitStretch ?? 1);
        const fit = computeLocalStretchFit(baseDur, c.targetDurationSec, c.fitStretch ?? 1);
        if (fit.status === 'overrun') count += 1;
      }
    }
    return count;
  }, [tracks]);
  const [timelineStatus, setTimelineStatus] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);
  const [synthesizingClipIds, setSynthesizingClipIds] = useState<Set<string>>(
    () => new Set()
  );
  const [newClipText, setNewClipText] = useState<string>('');
  const [tagMenuDismissed, setTagMenuDismissed] = useState<boolean>(false);
  const [addSelection, setAddSelection] = useState<{ start: number; end: number }>({
    start: 0,
    end: 0,
  });
  const [addTagActiveIndex, setAddTagActiveIndex] = useState<number>(0);
  const [editSelection, setEditSelection] = useState<{ start: number; end: number }>({
    start: 0,
    end: 0,
  });
  const [editTagMenuDismissed, setEditTagMenuDismissed] = useState<boolean>(false);
  const [editTagActiveIndex, setEditTagActiveIndex] = useState<number>(0);
  const [clipWaveforms, setClipWaveforms] = useState<Record<string, number[]>>({});
  const clipWaveformsRef = useRef<Record<string, number[]>>(clipWaveforms);
  clipWaveformsRef.current = clipWaveforms;
  const [hydratedClipIds, setHydratedClipIds] = useState<Set<string>>(() => new Set());
  const hydratedClipIdsRef = useRef<Set<string>>(hydratedClipIds);
  hydratedClipIdsRef.current = hydratedClipIds;
  const [confirmDeleteTrackId, setConfirmDeleteTrackId] = useState<string | null>(null);
  const [showScriptModal, setShowScriptModal] = useState<boolean>(false);
  const scriptDialogRef = useDialogFocus<HTMLDivElement>(showScriptModal, {
    onClose: () => setShowScriptModal(false),
  });
  const [scriptDraft, setScriptDraft] = useState<string>(
    'Host: Welcome back everyone.\nGuest: [laugh] Glad to be here! Tell me what is new.\nNarrator: [sigh] And so the story continued.'
  );
  const [scriptMode, setScriptMode] = useState<'append' | 'replace'>('append');
  const [showProjectMenu, setShowProjectMenu] = useState<boolean>(false);
  const [editingClip, setEditingClip] = useState<{
    fromTrackId: string;
    toTrackId: string;
    clipId: string;
    text: string;
    startSec: string;
    speed: string;
  } | null>(null);
  const [draggedClip, setDraggedClip] = useState<{
    trackId: string;
    clipId: string;
    startX: number;
    initialStartSec: number;
    moved: boolean;
  } | null>(null);
  const [isScrubbingRuler, setIsScrubbingRuler] = useState<boolean>(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    trackId: string;
    clipId: string;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [trimDrag, setTrimDrag] = useState<{
    trackId: string;
    clipId: string;
    edge: 'start' | 'end';
    startX: number;
    initialClip: TimelineClipData;
    deltaSec: number;
  } | null>(null);
  const trimDragRef = useRef<typeof trimDrag>(null);
  trimDragRef.current = trimDrag;
  const [clipClipboard, setClipClipboard] = useState<TimelineClipData | null>(null);
  const [pendingMasterAutoPlay, setPendingMasterAutoPlay] = useState<boolean>(false);
  const [showEdgeConsent, setShowEdgeConsent] = useState<boolean>(false);
  const pendingEdgeActionRef = useRef<(() => void) | null>(null);

  const renderAbortRef = useRef<AbortController | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const addSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const editSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const projectFileInputRef = useRef<HTMLInputElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);

  // Single unified <audio> element for master mix (fixes dual-audio collision!)
  const masterAudioRef = useRef<HTMLAudioElement | null>(null);
  const [masterAudioEl, setMasterAudioEl] = useState<HTMLAudioElement | null>(null);
  const attachMasterAudio = useCallback((el: HTMLAudioElement | null) => {
    masterAudioRef.current = el;
    setMasterAudioEl(el);
  }, []);
  const masterAudioUrlRef = useRef<string | null>(null);

  // Single <audio> element for auditioning individual clips
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  const clipAudioUrlRef = useRef<string | null>(null);
  const tracksRef = useRef<TimelineTrackData[]>(tracks);
  tracksRef.current = tracks;
  const synthTokenRef = useRef(0);
  const synthTokensRef = useRef<Map<string, number>>(new Map());
  const auditionTokenRef = useRef(0);
  const auditionAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const beginClipSynth = useCallback((clipId: string) => {
    const token = ++synthTokenRef.current;
    synthTokensRef.current.set(clipId, token);
    setSynthesizingClipIds((prev) => {
      const next = new Set(prev);
      next.add(clipId);
      return next;
    });
    return token;
  }, []);
  const endClipSynth = useCallback((clipId: string, token: number) => {
    if (synthTokensRef.current.get(clipId) !== token) return;
    synthTokensRef.current.delete(clipId);
    if (!isMountedRef.current) return;
    setSynthesizingClipIds((prev) => {
      if (!prev.has(clipId)) return prev;
      const next = new Set(prev);
      next.delete(clipId);
      return next;
    });
  }, []);
  const stopClipAudio = useCallback(() => {
    auditionAbortRef.current?.abort();
    auditionAbortRef.current = null;
    if (clipAudioRef.current) {
      clipAudioRef.current.onended = null;
      clipAudioRef.current.onerror = null;
      clipAudioRef.current.pause();
      clipAudioRef.current = null;
    }
    if (clipAudioUrlRef.current) {
      URL.revokeObjectURL(clipAudioUrlRef.current);
      clipAudioUrlRef.current = null;
    }
    setPlayingClipId(null);
  }, []);

  const ensureClipWaveform = useCallback(async (sourceId: string, blob?: Blob) => {
    if (!blob) return;
    if (clipWaveformsRef.current[sourceId]) return;
    const url = URL.createObjectURL(blob);
    try {
      const peaks = await decodePeakEnvelope(url, 84);
      if (peaks) {
        setClipWaveforms((prev) =>
          prev[sourceId] ? prev : { ...prev, [sourceId]: Array.from(peaks) }
        );
      }
    } catch (err) {
      console.warn('Could not decode clip waveform:', err);
    } finally {
      URL.revokeObjectURL(url);
    }
  }, []);

  // Hydrate Redux project once from localStorage (or seed demo on first visit)
  useEffect(() => {
    if (hydrated) return;
    const saved = loadTimelineProjectFromStorage();
    if (saved) {
      dispatch(hydrateTimeline(saved));
    } else {
      const demoTracks = buildDemoTimelineTracks(voices);
      dispatch(
        hydrateTimeline({
          version: 1,
          projectName: 'Untitled Story',
          zoomPxPerSec: 45,
          autoSequence: true,
          gapSec: 0.35,
          activeTrackId: demoTracks[0]?.id || '',
          tracks: demoTracks,
        })
      );
    }
  }, [dispatch, hydrated, voices]);

  // Restore saved clip audio blobs + waveforms from IndexedDB across tab switches & restarts.
  // Blobs are keyed by audio source id so split/trimmed/duplicated clips share one decode.
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const allClips = tracks.flatMap((t) =>
      t.clips.map((c) => ({ trackId: t.id, clip: c }))
    );
    const savedClips = allClips.filter(({ clip }) => clip.isSynthesized);
    if (savedClips.length === 0) return;
    // Cache entries are keyed by source clip id + audio fingerprint. Two clips
    // can share a source id while carrying different fingerprints after a text
    // edit, so load each distinct (source, fingerprint) pair independently.
    const pairKeys = new Map<string, { sourceId: string; fingerprint: string }>();
    const sourceFingerprints = new Map<string, Set<string>>();
    for (const { clip } of savedClips) {
      const sourceId = getClipAudioSourceId(clip);
      const fingerprint = clipAudioFingerprint(clip);
      if (!pairKeys.has(`${sourceId}\u0000${fingerprint}`)) {
        pairKeys.set(`${sourceId}\u0000${fingerprint}`, { sourceId, fingerprint });
      }
      const fps = sourceFingerprints.get(sourceId) ?? new Set<string>();
      fps.add(fingerprint);
      sourceFingerprints.set(sourceId, fps);
    }
    const uniqueSourceIds: string[] = [];
    const singleFingerprints: Record<string, string> = {};
    const conflictingPairs: Array<{ key: string; sourceId: string; fingerprint: string }> = [];
    for (const [sourceId, fps] of sourceFingerprints) {
      if (fps.size === 1) {
        uniqueSourceIds.push(sourceId);
        singleFingerprints[sourceId] = Array.from(fps)[0];
      } else {
        for (const [key, req] of pairKeys) {
          if (req.sourceId === sourceId) conflictingPairs.push({ key, ...req });
        }
      }
    }

    void Promise.all([
      loadAllClipAudioBlobs(uniqueSourceIds, singleFingerprints, true).then((blobs) => {
        const entries: Array<[string, Blob | undefined]> = [];
        for (const [sourceId, fingerprint] of Object.entries(singleFingerprints)) {
          const blob = blobs.get(sourceId);
          if (blob) entries.push([`${sourceId}\u0000${fingerprint}`, blob]);
        }
        return entries;
      }),
      Promise.all(
        conflictingPairs.map(async ({ key, sourceId, fingerprint }) => {
          const blob = await loadClipAudioBlob(sourceId, fingerprint, true);
          return [key, blob] as const;
        })
      ),
    ]).then(([singleEntries, conflictEntries]) => {
      if (cancelled) return;
      const blobsByPair = new Map<string, Blob>();
      for (const [key, blob] of [...singleEntries, ...conflictEntries]) {
        if (blob) blobsByPair.set(key, blob);
      }
      const present = new Set<string>();
      for (const { trackId, clip } of savedClips) {
        const sourceId = getClipAudioSourceId(clip);
        const pairKey = `${sourceId}\u0000${clipAudioFingerprint(clip)}`;
        const blob = blobsByPair.get(pairKey);
        if (blob) {
          present.add(clip.id);
          void ensureClipWaveform(clipWaveformCacheKey(clip), blob);
        } else {
          dispatch(clearClipRenderedFlag({ trackId, clipId: clip.id }));
        }
      }
      if (present.size > 0) {
        setHydratedClipIds((prev) => {
          const next = new Set(prev);
          present.forEach((id) => next.add(id));
          return next;
        });
      }
    });

    return () => {
      cancelled = true;
    };
    // Intentionally hydrate on mount/re-hydration; subsequent saves update clipWaveforms directly
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  // Auto-save project metadata & Voice-Over settings to localStorage whenever Redux timeline changes
  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setTimeout(() => {
      saveTimelineProjectToStorage({
        version: 1,
        projectName,
        zoomPxPerSec,
        autoSequence,
        gapSec,
        activeTrackId,
        tracks,
        voiceOver,
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [hydrated, projectName, zoomPxPerSec, autoSequence, gapSec, activeTrackId, tracks, voiceOver]);

  // Abort renders & revoke transient object URLs on unmount (blobs stay safe in IndexedDB!)
  useEffect(() => {
    return () => {
      renderAbortRef.current?.abort();
      auditionAbortRef.current?.abort();
      if (clipAudioRef.current) {
        clipAudioRef.current.onended = null;
        clipAudioRef.current.onerror = null;
        clipAudioRef.current.pause();
        clipAudioRef.current = null;
      }
      if (clipAudioUrlRef.current) {
        URL.revokeObjectURL(clipAudioUrlRef.current);
        clipAudioUrlRef.current = null;
      }
      if (masterAudioUrlRef.current) {
        URL.revokeObjectURL(masterAudioUrlRef.current);
        masterAudioUrlRef.current = null;
      }
    };
  }, []);

  // Close Project menu on outside click / Escape
  useEffect(() => {
    if (!showProjectMenu) return;
    const onDown = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setShowProjectMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowProjectMenu(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showProjectMenu]);

  // Auto-play freshly rendered master audio once React attaches src to unified <audio>
  useEffect(() => {
    if (!pendingMasterAutoPlay || !masterAudioUrl || !masterAudioEl) return;
    setPendingMasterAutoPlay(false);
    try {
      masterAudioEl.currentTime =
        currentTimeSec >= (masterAudioEl.duration || Infinity) ? 0 : Math.max(0, currentTimeSec);
    } catch {
      // Wait for metadata if not ready yet
    }
    masterAudioEl
      .play()
      .catch((err) =>
        setTimelineStatus({ text: `Playback error: ${err?.message || err}`, isError: true })
      );
  }, [pendingMasterAutoPlay, masterAudioUrl, masterAudioEl, currentTimeSec]);

  const totalClipsCount = useMemo(
    () => tracks.reduce((sum, t) => sum + t.clips.length, 0),
    [tracks]
  );
  const renderedClipsCount = useMemo(
    () => tracks.reduce((sum, t) => sum + t.clips.filter((c) => c.isSynthesized).length, 0),
    [tracks]
  );
  const totalDurationSec = useMemo(
    () =>
      Math.max(
        16,
        ...tracks.flatMap((t) => t.clips.map((c) => c.startSec + c.durationSec + 2))
      ),
    [tracks]
  );
  const overlapConflicts = useMemo(() => findOverlapConflicts(tracks), [tracks]);
  const pinnedClipIds = useMemo(() => {
    const ids = new Set<string>();
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (clip.pinnedStart) ids.add(clip.id);
      }
    }
    return ids;
  }, [tracks]);
  const selectedClipInfo = useMemo(
    () => (selectedClipId ? findCurrentClip(tracks, selectedClipId) : null),
    [tracks, selectedClipId]
  );
  const splitCandidate = useMemo(() => {
    const canSplit = (c: TimelineClipData) =>
      Boolean(splitClipAtTime(c, currentTimeSec, '__split_probe__'));
    if (selectedClipInfo && canSplit(selectedClipInfo.clip)) {
      return selectedClipInfo;
    }
    const activeTrack = tracks.find((t) => t.id === activeTrackId) || tracks[0];
    const activeClip = activeTrack?.clips.find(canSplit);
    if (activeTrack && activeClip) return { track: activeTrack, clip: activeClip };
    for (const track of tracks) {
      if (track.id === activeTrack?.id) continue;
      const clip = track.clips.find(canSplit);
      if (clip) return { track, clip };
    }
    return null;
  }, [selectedClipInfo, tracks, activeTrackId, currentTimeSec]);

  // Drag clips horizontally with 0.1s snap. A small threshold keeps plain
  // clicks (select clip) from pinning or nudging it.
  useEffect(() => {
    if (!draggedClip) return;
    const onMove = (e: PointerEvent) => {
      const deltaX = e.clientX - draggedClip.startX;
      if (!draggedClip.moved && Math.abs(deltaX) < 4) return;
      const deltaSec = deltaX / zoomPxPerSec;
      const newStartSec = Math.max(
        0,
        Math.round((draggedClip.initialStartSec + deltaSec) * 10) / 10
      );
      if (!draggedClip.moved) {
        setDraggedClip((cur) => (cur ? { ...cur, moved: true } : cur));
      }
      dispatch(
        moveClipStart({
          trackId: draggedClip.trackId,
          clipId: draggedClip.clipId,
          startSec: newStartSec,
        })
      );
    };
    const onUp = () => setDraggedClip(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [draggedClip, zoomPxPerSec, dispatch]);

  // Non-destructive trim handles: preview locally while dragging, commit one
  // undoable reducer action on release. Cached audio is never re-synthesized.
  const isTrimmingClip = trimDrag !== null;
  useEffect(() => {
    if (!isTrimmingClip) return;
    const onMove = (e: PointerEvent) => {
      const cur = trimDragRef.current;
      if (!cur) return;
      const deltaSec = Math.round(((e.clientX - cur.startX) / zoomPxPerSec) * 20) / 20;
      if (Math.abs(deltaSec - cur.deltaSec) < 0.001) return;
      const next = { ...cur, deltaSec };
      trimDragRef.current = next;
      setTrimDrag(next);
    };
    const finish = (commit: boolean) => {
      const cur = trimDragRef.current;
      trimDragRef.current = null;
      setTrimDrag(null);
      if (!cur || !commit || Math.abs(cur.deltaSec) < 0.001) return;
      const next = trimClipWindow(cur.initialClip, cur.edge, cur.deltaSec);
      if (!next) return;
      if (playingClipId === cur.clipId) {
        auditionTokenRef.current += 1;
        stopClipAudio();
      }
      dispatch(
        trimClip({
          trackId: cur.trackId,
          clipId: cur.clipId,
          edge: cur.edge,
          deltaSec: cur.deltaSec,
        })
      );
      setTimelineStatus({
        text: `Trimmed clip to ${next.durationSec.toFixed(2)}s (non-destructive — cached audio reused).`,
      });
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [isTrimmingClip, zoomPxPerSec, dispatch, playingClipId, stopClipAudio]);

  // Close clip context menu on outside pointerdown, scroll, resize, or Escape.
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: PointerEvent) => {
      if (contextMenuRef.current && contextMenuRef.current.contains(e.target as Node)) return;
      setContextMenu(null);
    };
    const onScroll = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    const onResize = () => setContextMenu(null);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  // Scrub ruler cleanly via pointer
  useEffect(() => {
    if (!isScrubbingRuler) return;
    const updateFromClientX = (clientX: number) => {
      const el = rulerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const t = Math.max(0, Math.min(totalDurationSec, (clientX - rect.left) / zoomPxPerSec));
      const snapped = Math.round(t * 20) / 20;
      setCurrentTimeSec(snapped);
      if (masterAudioRef.current && Number.isFinite(masterAudioRef.current.duration)) {
        masterAudioRef.current.currentTime = Math.min(masterAudioRef.current.duration, snapped);
      }
    };
    const onMove = (e: PointerEvent) => updateFromClientX(e.clientX);
    const onUp = () => setIsScrubbingRuler(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [isScrubbingRuler, totalDurationSec, zoomPxPerSec]);

  const setNewMasterAudioBlob = useCallback((wavBlob: Blob) => {
    if (masterAudioUrlRef.current) {
      URL.revokeObjectURL(masterAudioUrlRef.current);
    }
    const url = URL.createObjectURL(wavBlob);
    masterAudioUrlRef.current = url;
    setMasterAudioUrl(url);
    return url;
  }, []);

  const clearMasterAudioUrl = useCallback(() => {
    masterAudioRef.current?.pause();
    setIsPlaying(false);
    if (masterAudioUrlRef.current) {
      URL.revokeObjectURL(masterAudioUrlRef.current);
      masterAudioUrlRef.current = null;
    }
    setMasterAudioUrl(null);
  }, []);

  // Restore a saved master mix whenever the current timeline matches its
  // fingerprint (reload, tab switch, or undo back to a rendered state) instead
  // of making the user render again.
  useEffect(() => {
    if (!hydrated || !isMasterDirty || isRenderingMaster) return;
    const hasClips = tracks.some((t) => t.clips.length > 0);
    if (!hasClips) return;
    const fingerprint = `${computeTimelineRenderFingerprint(tracks)}::vo:${voiceOverMixKey}`;
    const cached = getCachedMasterAudioBlob(fingerprint);
    if (cached) {
      masterBlobRef.current = cached;
      setNewMasterAudioBlob(cached);
      dispatch(setMasterDirty(false));
      return;
    }
    let cancelled = false;
    void loadMasterAudioBlob(fingerprint).then((blob) => {
      if (cancelled || !blob) return;
      if (`${computeTimelineRenderFingerprint(tracksRef.current)}::vo:${voiceOverMixKey}` !== fingerprint) return;
      masterBlobRef.current = blob;
      setNewMasterAudioBlob(blob);
      dispatch(setMasterDirty(false));
      setTimelineStatus({ text: 'Restored saved master mix for this timeline.' });
    });
    return () => {
      cancelled = true;
    };
  }, [hydrated, isMasterDirty, isRenderingMaster, tracks, voiceOverMixKey, dispatch, setNewMasterAudioBlob]);

  const decodeBlobDurationSec = useCallback(async (blob: Blob): Promise<number | null> => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      const ctx = new AudioCtx();
      try {
        const buf = await ctx.decodeAudioData((await blob.arrayBuffer()).slice(0));
        return buf.duration;
      } finally {
        ctx.close().catch(() => {});
      }
    } catch (err) {
      console.warn('Could not read exact clip duration; keeping estimate:', err);
      return null;
    }
  }, []);

  const synthesizeAndPersistClip = useCallback(
    async (
      track: TimelineTrackData,
      clip: TimelineClipData,
      signal?: AbortSignal
    ): Promise<Blob> => {
      const fingerprint = clipAudioFingerprint(clip);
      const sourceId = getClipAudioSourceId(clip);
      const matchesCurrentClip = () => {
        const current = findCurrentClip(tracksRef.current, clip.id);
        return (
          current !== null &&
          clipAudioFingerprint(current.clip) === fingerprint
        );
      };
      // Reuse any cached blob whose content fingerprint matches, even when the
      // stale clip flag was cleared by an edit/undo/restore. Legacy cached
      // blobs without a fingerprint are still accepted for existing projects.
      // Split/trimmed/duplicated clips resolve through their shared source id.
      const existing =
        getCachedClipAudioBlob(sourceId, fingerprint, clip.isSynthesized) ||
        (await loadClipAudioBlob(sourceId, fingerprint, clip.isSynthesized));
      if (existing) {
        if (!matchesCurrentClip()) return existing;
        const current = findCurrentClip(tracksRef.current, clip.id)!;
        const duration = await decodeBlobDurationSec(existing);
        const nextDuration = duration && Number.isFinite(duration) ? duration : current.clip.durationSec;
        const currentHasWindow =
          clipHasAudioWindow(current.clip) ||
          getClipAudioSourceId(current.clip) !== current.clip.id;
        if (
          !current.clip.isSynthesized ||
          (!currentHasWindow && Math.abs(current.clip.durationSec - nextDuration) > 0.05)
        ) {
          dispatch(
            markClipRendered({
              trackId: current.track.id,
              clipId: clip.id,
              durationSec: nextDuration,
              sourceDurationSec: duration ?? current.clip.sourceDurationSec ?? nextDuration,
              backend: current.clip.backend,
            })
          );
        }
        setHydratedClipIds((prev) => {
          if (prev.has(clip.id)) return prev;
          const next = new Set(prev);
          next.add(clip.id);
          return next;
        });
        if (isMountedRef.current) {
          void ensureClipWaveform(clipWaveformCacheKey(clip), existing);
        }
        return existing;
      }

      const selectedVoice = voiceById.get(clip.voiceId || track.voiceId);
      const token = beginClipSynth(clip.id);
      try {
        const { blob, metadata } = await api.synthesizeDirectWithMeta({
          input: clip.text,
          voice: clip.voiceId || track.voiceId,
          model: selectedVoice?.engine_id,
          speed: clip.speed ?? 1.0,
          signal,
        });

        // The clip may have been edited, deleted, or replaced while synthesis
        // was in flight. Never overwrite/commit audio for stale content.
        if (!matchesCurrentClip()) return blob;

        await saveClipAudioBlob(sourceId, blob, fingerprint);
        const current = findCurrentClip(tracksRef.current, clip.id);
        if (!current || clipAudioFingerprint(current.clip) !== fingerprint) return blob;

        const decodedDuration = await decodeBlobDurationSec(blob);
        const durationSec =
          decodedDuration && Number.isFinite(decodedDuration)
            ? decodedDuration
            : current.clip.durationSec;

        if (!matchesCurrentClip()) return blob;
        const latest = findCurrentClip(tracksRef.current, clip.id)!;
        dispatch(
          markClipRendered({
            trackId: latest.track.id,
            clipId: clip.id,
            durationSec,
            sourceDurationSec: durationSec,
            backend: metadata.backend,
          })
        );
        setHydratedClipIds((prev) => {
          const next = new Set(prev);
          next.add(clip.id);
          return next;
        });
        if (isMountedRef.current) {
          void ensureClipWaveform(`${sourceId}::${fingerprint}`, blob);
        }
        return blob;
      } finally {
        endClipSynth(clip.id, token);
      }
    },
    [
      beginClipSynth,
      decodeBlobDurationSec,
      dispatch,
      endClipSynth,
      ensureClipWaveform,
      voiceById,
    ]
  );

  const handleCancelRender = () => {
    renderAbortRef.current?.abort();
  };

  const handleRenderAllClips = async () => {
    const pending = tracks.flatMap((t) =>
      t.clips.filter((c) => !c.isSynthesized).map((c) => ({ track: t, clip: c }))
    );
    if (pending.length === 0) {
      setTimelineStatus({ text: 'All clips are already rendered and saved.' });
      return;
    }
    renderAbortRef.current?.abort();
    const controller = new AbortController();
    renderAbortRef.current = controller;
    setIsRenderingMaster(true);
    setRenderProgress({
      mode: 'clips',
      stage: 'synthesizing',
      done: 0,
      total: pending.length,
      itemLabel: `Clip 1 of ${pending.length} · ${pending[0].track.name}`,
    });
    setTimelineStatus({ text: `Rendering ${pending.length} pending clip(s)…` });
    try {
      for (let i = 0; i < pending.length; i++) {
        if (controller.signal.aborted) break;
        const { track, clip } = pending[i];
        const itemLabel = `Clip ${i + 1} of ${pending.length} · ${track.name}`;
        setRenderProgress({
          mode: 'clips',
          stage: 'synthesizing',
          done: i,
          total: pending.length,
          itemLabel,
        });
        setTimelineStatus({
          text: `Rendering ${i + 1}/${pending.length} (${track.name})…`,
        });
        await synthesizeAndPersistClip(track, clip, controller.signal);
        if (controller.signal.aborted) break;
        setRenderProgress({
          mode: 'clips',
          stage: 'synthesizing',
          done: i + 1,
          total: pending.length,
          itemLabel,
        });
      }
      if (controller.signal.aborted) {
        setTimelineStatus({ text: 'Batch render cancelled (completed clips saved).' });
      } else {
        setTimelineStatus({ text: `Rendered & saved ${pending.length} clip(s).` });
      }
    } catch (err: any) {
      if (isAbortError(err)) {
        setTimelineStatus({ text: 'Batch render cancelled (completed clips saved).' });
      } else {
        setTimelineStatus({
          text: err?.message || 'Clip rendering failed.',
          isError: true,
        });
      }
    } finally {
      if (renderAbortRef.current === controller) {
        renderAbortRef.current = null;
      }
      setIsRenderingMaster(false);
      setRenderProgress(null);
    }
  };

  const handleRenderMaster = async (): Promise<string | null> => {
    renderAbortRef.current?.abort();
    auditionTokenRef.current += 1;
    stopClipAudio();
    const controller = new AbortController();
    renderAbortRef.current = controller;
    setTimelineStatus(null);
    try {
      setIsRenderingMaster(true);
      const anySoloed = tracks.some((t) => t.isSoloed);
      const allActiveClips = tracks
        .filter((t) => (anySoloed ? t.isSoloed && !t.isMuted : !t.isMuted))
        .flatMap((t) =>
          t.clips.map((c) => ({
            track: t,
            clip: c,
          }))
        )
        .sort((a, b) => a.clip.startSec - b.clip.startSec);

      if (allActiveClips.length === 0) {
        setTimelineStatus({
          text: 'No active unmuted clips on timeline to render.',
          isError: true,
        });
        return null;
      }

      // Reuse an already-rendered master for identical tracks/clips/timing + Voice-Over bed.
      const initialFingerprint = `${computeTimelineRenderFingerprint(tracks)}::vo:${voiceOverMixKey}`;
      const cachedMaster =
        getCachedMasterAudioBlob(initialFingerprint) ||
        (await loadMasterAudioBlob(initialFingerprint));
      if (cachedMaster) {
        if (controller.signal.aborted) return null;
        masterBlobRef.current = cachedMaster;
        const cachedUrl = setNewMasterAudioBlob(cachedMaster);
        dispatch(setMasterDirty(false));
        setTimelineStatus({
          text: 'Restored saved master mix (timeline unchanged).',
        });
        return cachedUrl;
      }

      const renderConfigKey = () =>
        JSON.stringify(
          tracksRef.current.map((t) => ({
            id: t.id,
            voiceId: t.voiceId,
            volume: t.volume,
            pan: t.pan,
            isMuted: t.isMuted,
            isSoloed: t.isSoloed,
            clips: t.clips.map((c) => ({
              id: c.id,
              // Only guard manually pinned positions; synthesis itself updates
              // real durationSec and auto-sequences unpinned clips.
              ...(c.pinnedStart ? { startSec: c.startSec } : {}),
              sourceAudioClipId: c.sourceAudioClipId ?? null,
              sourceOffsetSec: getClipSourceOffsetSec(c),
              text: c.text,
              voiceId: c.voiceId,
              speed: c.speed ?? 1,
            })),
          }))
        );
      const initialConfigKey = renderConfigKey();

      const sampleRate = 24000;
      const decodeCtx = new (window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
          .webkitOfflineAudioContext)(1, sampleRate, sampleRate);

      const decodedClips: Array<{
        track: TimelineTrackData;
        clip: TimelineClipData;
        buffer: AudioBuffer;
      }> = [];

      const total = allActiveClips.length;
      setRenderProgress({
        mode: 'master',
        stage: allActiveClips[0].clip.isSynthesized ? 'loading' : 'synthesizing',
        done: 0,
        total,
        itemLabel: `Clip 1 of ${total} · ${allActiveClips[0].track.name}`,
      });
      for (let i = 0; i < allActiveClips.length; i++) {
        const { track, clip } = allActiveClips[i];
        if (controller.signal.aborted) return null;
        const hasCachedBlob = Boolean(
          getCachedClipAudioBlob(
            getClipAudioSourceId(clip),
            clipAudioFingerprint(clip),
            clip.isSynthesized
          )
        );
        const itemStage: TimelineProgressStage = hasCachedBlob ? 'loading' : 'synthesizing';
        const itemLabel = `Clip ${i + 1} of ${total} · ${track.name}`;
        setRenderProgress({
          mode: 'master',
          stage: itemStage,
          done: i,
          total,
          itemLabel,
        });
        setTimelineStatus({
          text: `${hasCachedBlob ? 'Restoring saved' : 'Synthesizing'} clip ${i + 1}/${total} (${track.name})…`,
        });
        const blob = await synthesizeAndPersistClip(track, clip, controller.signal);
        if (controller.signal.aborted) return null;
        if (renderConfigKey() !== initialConfigKey) {
          throw new Error('Timeline changed during render — render cancelled.');
        }
        // Let React commit any auto-sequenced timing corrections before reading it.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        const latest = findCurrentClip(tracksRef.current, clip.id);
        const timingClip = latest?.clip ?? clip;
        let audioBuffer: AudioBuffer;
        try {
          const arrayBuf = await blob.arrayBuffer();
          audioBuffer = await decodeCtx.decodeAudioData(arrayBuf.slice(0));
        } catch (decodeErr: any) {
          throw new Error(
            `Clip "${clip.text.slice(0, 32)}…" (${track.name}) failed to decode: ${
              decodeErr?.message || decodeErr
            }`
          );
        }
        decodedClips.push({ track: latest?.track ?? track, clip: timingClip, buffer: audioBuffer });
        setRenderProgress({
          mode: 'master',
          stage: itemStage,
          done: i + 1,
          total,
          itemLabel,
        });
      }

      const applyFitStretchToBuffer = (
        ctx: BaseAudioContext,
        buf: AudioBuffer,
        clip: TimelineClipData
      ): AudioBuffer => {
        const stretch = clip.fitStretch ?? 1;
        if (Math.abs(stretch - 1) <= 0.01) return buf;
        const startFrame = Math.min(
          buf.length,
          Math.max(0, Math.round(getClipSourceOffsetSec(clip) * buf.sampleRate))
        );
        const sourceSpan =
          startFrame > 0 && clip.sourceDurationSec
            ? Math.round(Math.min(buf.duration - getClipSourceOffsetSec(clip), clip.durationSec * stretch) * buf.sampleRate)
            : buf.length - startFrame;
        const endFrame = Math.min(buf.length, Math.max(startFrame + 1, startFrame + sourceSpan));
        const stretchedCh0 = wsolaTimeStretch(
          buf.getChannelData(0).subarray(startFrame, endFrame),
          buf.sampleRate,
          stretch
        );
        const out = ctx.createBuffer(buf.numberOfChannels, stretchedCh0.length, buf.sampleRate);
        out.getChannelData(0).set(stretchedCh0);
        for (let ch = 1; ch < buf.numberOfChannels; ch++) {
          out.getChannelData(ch).set(
            wsolaTimeStretch(
              buf.getChannelData(ch).subarray(startFrame, endFrame),
              buf.sampleRate,
              stretch
            )
          );
        }
        return out;
      };

      const mixItemEndTime = (item: { clip: TimelineClipData; buffer: AudioBuffer }) => {
        if (item.clip.fitStretch && Math.abs(item.clip.fitStretch - 1) > 0.01) {
          return item.clip.startSec + Math.max(0.01, item.buffer.duration);
        }
        const sourceOffset = Math.min(
          getClipSourceOffsetSec(item.clip),
          Math.max(0, item.buffer.duration - 0.01)
        );
        const visibleDuration = clipHasAudioWindow(item.clip)
          ? Math.min(item.clip.durationSec, Math.max(0.01, item.buffer.duration - sourceOffset))
          : item.buffer.duration;
        return item.clip.startSec + Math.max(0.01, visibleDuration);
      };
      const bgmBlob =
        !voiceOver.bgmMuted && voiceOver.bgmFileName
          ? getCachedBedAudioBlob() || (await loadBedAudioBlob())
          : undefined;
      let bgmBuffer: AudioBuffer | null = null;
      if (bgmBlob) {
        try {
          const rawBgm = await bgmBlob.arrayBuffer();
          bgmBuffer = await decodeCtx.decodeAudioData(rawBgm.slice(0));
        } catch (bgmErr: any) {
          throw new Error(
            `Music bed "${voiceOver.bgmFileName}" failed to decode: ${bgmErr?.message || bgmErr}`
          );
        }
      }

      const stretchedClips = decodedClips.map((d) => ({
        ...d,
        buffer: applyFitStretchToBuffer(decodeCtx, d.buffer, d.clip),
      }));

      const dialogueEndTime = stretchedClips.reduce((m, d) => Math.max(m, mixItemEndTime(d)), 0);
      const bedNaturalEnd = bgmBuffer
        ? voiceOver.bgmOffsetSec + bgmBuffer.duration
        : 0;
      const actualEndTime = Math.max(
        dialogueEndTime,
        voiceOver.bgmLoop ? dialogueEndTime : bedNaturalEnd
      );
      const renderLengthSec = Math.max(1, actualEndTime + 0.5);
      const mixCtx = new (window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
          .webkitOfflineAudioContext)(
        2,
        Math.max(sampleRate, Math.ceil(renderLengthSec * sampleRate)),
        sampleRate
      );

      if (bgmBuffer) {
        const bgmSource = mixCtx.createBufferSource();
        bgmSource.buffer = bgmBuffer;
        if (voiceOver.bgmLoop) bgmSource.loop = true;
        const bgmGain = mixCtx.createGain();
        const voiceRanges = stretchedClips.map((d) => ({
          startSec: d.clip.startSec,
          endSec: mixItemEndTime(d),
        }));
        const bedEndSec = voiceOver.bgmLoop
          ? renderLengthSec
          : Math.min(renderLengthSec, voiceOver.bgmOffsetSec + bgmBuffer.duration);
        const points = computeBgmEnvelope({
          voiceRanges,
          totalDurationSec: renderLengthSec,
          baseGain: Math.max(0, Math.min(1, voiceOver.bgmVolume)),
          duckingEnabled: voiceOver.duckingEnabled,
          duckDb: voiceOver.duckDb,
          offsetSec: voiceOver.bgmOffsetSec,
          fadeInSec: voiceOver.bgmFadeInSec,
          fadeOutSec: voiceOver.bgmFadeOutSec,
          bedEndSec,
        });
        bgmGain.gain.setValueAtTime(points[0].gain, 0);
        for (let i = 1; i < points.length; i++) {
          bgmGain.gain.linearRampToValueAtTime(points[i].gain, points[i].time);
        }
        bgmSource.connect(bgmGain);
        bgmGain.connect(mixCtx.destination);
        const safeStart = Math.max(0, voiceOver.bgmOffsetSec);
        if (voiceOver.bgmLoop) {
          bgmSource.start(safeStart, 0, Math.max(0.05, renderLengthSec - safeStart));
        } else {
          bgmSource.start(safeStart);
        }
      }

      for (const item of stretchedClips) {
        const source = mixCtx.createBufferSource();
        source.buffer = item.buffer;

        const gainNode = mixCtx.createGain();
        gainNode.gain.value = item.track.volume;

        let lastNode: AudioNode = gainNode;
        if (typeof mixCtx.createStereoPanner === 'function' && item.track.pan !== 0) {
          const panner = mixCtx.createStereoPanner();
          panner.pan.value = Math.max(-1, Math.min(1, item.track.pan));
          gainNode.connect(panner);
          lastNode = panner;
        }

        source.connect(gainNode);
        lastNode.connect(mixCtx.destination);
        if (item.clip.fitStretch && Math.abs(item.clip.fitStretch - 1) > 0.01) {
          source.start(item.clip.startSec);
        } else if (clipHasAudioWindow(item.clip)) {
          const sourceOffset = Math.min(
            getClipSourceOffsetSec(item.clip),
            Math.max(0, item.buffer.duration - 0.01)
          );
          const visibleDuration = Math.max(
            0.01,
            Math.min(item.clip.durationSec, item.buffer.duration - sourceOffset)
          );
          source.start(item.clip.startSec, sourceOffset, visibleDuration);
        } else {
          source.start(item.clip.startSec);
        }
      }

      setRenderProgress({
        mode: 'master',
        stage: 'mixing',
        done: decodedClips.length,
        total: decodedClips.length,
        itemLabel: `Mixing ${decodedClips.length} clip${decodedClips.length === 1 ? '' : 's'} into stereo…`,
      });
      const renderedBuffer = await mixCtx.startRendering();
      if (controller.signal.aborted) return null;
      setRenderProgress({
        mode: 'master',
        stage: 'encoding',
        done: decodedClips.length,
        total: decodedClips.length,
        itemLabel: 'Encoding stereo WAV master…',
      });
      const norm = applyLoudnessTarget(
        renderedBuffer.getChannelData(0),
        renderedBuffer.numberOfChannels > 1
          ? renderedBuffer.getChannelData(1)
          : renderedBuffer.getChannelData(0),
        renderedBuffer.sampleRate,
        voiceOver.targetLufs
      );
      const wavBlob =
        voiceOver.targetLufs !== null
          ? encodeStereoPcm16Wav(norm.left, norm.right, renderedBuffer.sampleRate)
          : audioBufferToWav(renderedBuffer);
      const finalFingerprint = `${computeTimelineRenderFingerprint(tracksRef.current)}::vo:${voiceOverMixKey}`;
      await saveMasterAudioBlob(finalFingerprint, wavBlob);
      masterBlobRef.current = wavBlob;
      const url = setNewMasterAudioBlob(wavBlob);
      dispatch(setMasterDirty(false));
      const tags: string[] = [];
      if (bgmBuffer) tags.push(voiceOver.duckingEnabled ? 'ducked bed' : 'with bed');
      if (voiceOver.targetLufs !== null) tags.push(`${voiceOver.targetLufs} LUFS`);
      setTimelineStatus({
        text: `Master mix ready (${actualEndTime.toFixed(1)}s stereo WAV${tags.length ? ` · ${tags.join(' · ')}` : ''}).`,
      });
      return url;
    } catch (err: any) {
      if (isAbortError(err)) {
        setTimelineStatus({ text: 'Timeline render cancelled (completed clips saved).' });
        return null;
      }
      console.error('Master multi-track mix error:', err);
      setTimelineStatus({
        text: err?.message || 'Timeline synthesis failed — check selected character voice.',
        isError: true,
      });
      return null;
    } finally {
      if (renderAbortRef.current === controller) {
        renderAbortRef.current = null;
      }
      setIsRenderingMaster(false);
      setRenderProgress(null);
    }
  };

  const isEdgeCloudVoice = useCallback(
    (voiceId: string | undefined) => {
      if (!voiceId) return false;
      const voice = voiceById.get(voiceId);
      if (voice) return voice.engine_id === 'edge-tts';
      return /-Neural$/i.test(voiceId);
    },
    [voiceById]
  );

  const clipsUseEdgeCloud = useCallback(
    (items: Array<{ track: TimelineTrackData; clip: TimelineClipData }>) =>
      items.some(({ track, clip }) => isEdgeCloudVoice(clip.voiceId || track.voiceId)),
    [isEdgeCloudVoice]
  );

  const getActiveMasterClips = () => {
    const anySoloed = tracks.some((t) => t.isSoloed);
    return tracks
      .filter((t) => (anySoloed ? t.isSoloed && !t.isMuted : !t.isMuted))
      .flatMap((t) => t.clips.map((c) => ({ track: t, clip: c })))
      .sort((a, b) => a.clip.startSec - b.clip.startSec);
  };

  const requestRenderAllClips = () => {
    const pending = tracks.flatMap((t) =>
      t.clips.filter((c) => !c.isSynthesized).map((c) => ({ track: t, clip: c }))
    );
    if (clipsUseEdgeCloud(pending) && !hasEdgeCloudAcknowledgment()) {
      pendingEdgeActionRef.current = () => void handleRenderAllClips();
      setShowEdgeConsent(true);
      return;
    }
    void handleRenderAllClips();
  };

  const requestMasterRender = (autoPlay: boolean) => {
    const activeClips = getActiveMasterClips();
    const action = () => {
      void handleRenderMaster().then((url) => {
        if (url && autoPlay) setPendingMasterAutoPlay(true);
      });
    };
    if (clipsUseEdgeCloud(activeClips) && !hasEdgeCloudAcknowledgment()) {
      pendingEdgeActionRef.current = action;
      setShowEdgeConsent(true);
      return;
    }
    action();
  };

  const handlePickVideoFile = (file: File) => {
    if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    setVideoFile(file);
    setVideoPreviewUrl(URL.createObjectURL(file));
    dispatch(setVoiceOverState({ panelOpen: true }));
    setTimelineStatus({
      text: `Loaded local video preview "${file.name}" (session-only; re-select after reload).`,
    });
  };

  const handleClearVideo = () => {
    if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    setVideoFile(null);
    setVideoPreviewUrl(null);
  };

  const handlePickBgmFile = async (file: File) => {
    const MAX_BED_BYTES = 25 * 1024 * 1024;
    if (file.size > MAX_BED_BYTES) {
      setTimelineStatus({
        text: 'Music bed exceeds 25 MB browser cache limit — trim or compress it first.',
        isError: true,
      });
      return;
    }
    const saved = await saveBedAudioBlob(file);
    setBgmRevision((r) => r + 1);
    dispatch(setVoiceOverState({ bgmFileName: file.name, bgmMuted: false, bgmOffsetSec: 0 }));
    setTimelineStatus({
      text: saved
        ? `Music bed "${file.name}" saved locally with auto-ducking.`
        : `Music bed "${file.name}" loaded for this session.`,
    });
  };

  const handleClearBgm = async () => {
    stopLiveBgmPreview();
    await deleteBedAudioBlob();
    setBgmDurationSec(null);
    setBgmPeaks([]);
    dispatch(setVoiceOverState({ bgmFileName: null, bgmOffsetSec: 0 }));
    setTimelineStatus({ text: 'Removed music bed.' });
  };

  const handleToggleLiveBgmPreview = async () => {
    if (liveBgmRef.current) {
      stopLiveBgmPreview();
      return;
    }
    if (voiceOver.bgmMuted || !voiceOver.bgmFileName) return;
    if (masterAudioRef.current && !masterAudioRef.current.paused) {
      masterAudioRef.current.pause();
    }
    if (clipAudioRef.current || playingClipId) {
      auditionTokenRef.current += 1;
      stopClipAudio();
    }
    const blob = getCachedBedAudioBlob() || (await loadBedAudioBlob());
    if (!blob) {
      setTimelineStatus({ text: 'Music bed audio not available — re-import file.', isError: true });
      return;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    try {
      const buf = await ctx.decodeAudioData((await blob.arrayBuffer()).slice(0));
      const startAt = Math.max(0, Math.min(totalDurationSec - 0.1, currentTimeSec));
      const playLength = Math.max(0.1, totalDurationSec - startAt);
      const source = ctx.createBufferSource();
      source.buffer = buf;
      source.loop = voiceOver.bgmLoop;
      const gain = ctx.createGain();
      const bedEndSec = voiceOver.bgmLoop
        ? totalDurationSec
        : Math.min(totalDurationSec, voiceOver.bgmOffsetSec + buf.duration);
      const env = computeBgmEnvelope({
        voiceRanges: activeVoiceRanges,
        totalDurationSec,
        baseGain: Math.max(0, Math.min(1, voiceOver.bgmVolume)),
        duckingEnabled: voiceOver.duckingEnabled,
        duckDb: voiceOver.duckDb,
        offsetSec: voiceOver.bgmOffsetSec,
        fadeInSec: voiceOver.bgmFadeInSec,
        fadeOutSec: voiceOver.bgmFadeOutSec,
        bedEndSec,
      });
      const now = ctx.currentTime;
      const initial = env.find((p) => p.time >= startAt)?.gain ?? 0;
      gain.gain.setValueAtTime(initial, now);
      for (const pt of env) {
        if (pt.time > startAt) {
          gain.gain.linearRampToValueAtTime(pt.gain, now + (pt.time - startAt));
        }
      }
      source.connect(gain);
      gain.connect(ctx.destination);

      const relToBed = startAt - voiceOver.bgmOffsetSec;
      if (relToBed >= 0) {
        const offsetInBuf = voiceOver.bgmLoop ? relToBed % buf.duration : relToBed;
        if (offsetInBuf < buf.duration) {
          source.start(now, offsetInBuf, playLength);
        } else {
          ctx.close().catch(() => {});
          return;
        }
      } else {
        source.start(now + Math.abs(relToBed), 0, Math.max(0.05, playLength - Math.abs(relToBed)));
      }
      source.onended = () => {
        if (liveBgmRef.current?.source === source) stopLiveBgmPreview();
      };
      setIsLiveBgmPreviewing(true);
      const tick = () => {
        if (!liveBgmRef.current || liveBgmRef.current.source !== source) return;
        const pos = startAt + (ctx.currentTime - now);
        if (pos >= totalDurationSec) {
          setCurrentTimeSec(0);
          stopLiveBgmPreview();
          return;
        }
        setCurrentTimeSec(pos);
        liveBgmRef.current.rafId = window.requestAnimationFrame(tick);
      };
      liveBgmRef.current = {
        ctx,
        source,
        rafId: window.requestAnimationFrame(tick),
      };
    } catch (err: any) {
      ctx.close().catch(() => {});
      setTimelineStatus({ text: `Live bed preview failed: ${err?.message || err}`, isError: true });
    }
  };

  const handleExportStem = async (stem: 'vo' | 'bgm') => {
    setIsExportingStem(stem);
    try {
      const sampleRate = 24000;
      const decodeCtx = new (window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
          .webkitOfflineAudioContext)(1, sampleRate, sampleRate);
      if (stem === 'vo') {
        const anySoloed = tracks.some((t) => t.isSoloed);
        const activeClips = tracks
          .filter((t) => (anySoloed ? t.isSoloed && !t.isMuted : !t.isMuted))
          .flatMap((t) => t.clips.map((c) => ({ track: t, clip: c })))
          .sort((a, b) => a.clip.startSec - b.clip.startSec);
        if (activeClips.length === 0) {
          setTimelineStatus({ text: 'No unmuted clips to export VO stem.', isError: true });
          return;
        }
        const items: Array<{ track: TimelineTrackData; clip: TimelineClipData; buffer: AudioBuffer }> = [];
        for (const { track, clip } of activeClips) {
          const blob = await synthesizeAndPersistClip(track, clip);
          const buf = await decodeCtx.decodeAudioData((await blob.arrayBuffer()).slice(0));
          const stretch = clip.fitStretch ?? 1;
          let finalBuf = buf;
          if (Math.abs(stretch - 1) > 0.01) {
            const startFrame = Math.min(buf.length, Math.max(0, Math.round(getClipSourceOffsetSec(clip) * buf.sampleRate)));
            const ch0 = wsolaTimeStretch(buf.getChannelData(0).subarray(startFrame), buf.sampleRate, stretch);
            finalBuf = decodeCtx.createBuffer(buf.numberOfChannels, ch0.length, buf.sampleRate);
            finalBuf.getChannelData(0).set(ch0);
            for (let ch = 1; ch < buf.numberOfChannels; ch++) {
              finalBuf.getChannelData(ch).set(
                wsolaTimeStretch(buf.getChannelData(ch).subarray(startFrame), buf.sampleRate, stretch)
              );
            }
          }
          items.push({ track, clip, buffer: finalBuf });
        }
        const endSec = Math.max(1, ...items.map((it) => it.clip.startSec + it.buffer.duration));
        const mixCtx = new OfflineAudioContext(2, Math.ceil((endSec + 0.3) * sampleRate), sampleRate);
        for (const it of items) {
          const src = mixCtx.createBufferSource();
          src.buffer = it.buffer;
          const gain = mixCtx.createGain();
          gain.gain.value = it.track.volume;
          src.connect(gain);
          if (typeof mixCtx.createStereoPanner === 'function' && it.track.pan !== 0) {
            const pan = mixCtx.createStereoPanner();
            pan.pan.value = Math.max(-1, Math.min(1, it.track.pan));
            gain.connect(pan);
            pan.connect(mixCtx.destination);
          } else {
            gain.connect(mixCtx.destination);
          }
          src.start(it.clip.startSec);
        }
        const rendered = await mixCtx.startRendering();
        const norm = applyLoudnessTarget(
          rendered.getChannelData(0),
          rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0),
          rendered.sampleRate,
          voiceOver.targetLufs
        );
        const wav = encodeStereoPcm16Wav(norm.left, norm.right, rendered.sampleRate);
        const url = URL.createObjectURL(wav);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${sanitizeFileName(projectName)}_vo_stem.wav`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setTimelineStatus({ text: `Exported VO stem (${endSec.toFixed(1)}s stereo WAV).` });
      } else {
        const bgmBlob = getCachedBedAudioBlob() || (await loadBedAudioBlob());
        if (!bgmBlob) {
          setTimelineStatus({ text: 'Import a music bed first to export Bed stem.', isError: true });
          return;
        }
        const bgmBuf = await decodeCtx.decodeAudioData((await bgmBlob.arrayBuffer()).slice(0));
        const lengthSec = Math.max(
          totalDurationSec,
          voiceOver.bgmLoop ? totalDurationSec : voiceOver.bgmOffsetSec + bgmBuf.duration
        );
        const mixCtx = new OfflineAudioContext(2, Math.ceil(lengthSec * sampleRate), sampleRate);
        const src = mixCtx.createBufferSource();
        src.buffer = bgmBuf;
        if (voiceOver.bgmLoop) src.loop = true;
        const gain = mixCtx.createGain();
        const points = computeBgmEnvelope({
          voiceRanges: activeVoiceRanges,
          totalDurationSec: lengthSec,
          baseGain: Math.max(0, Math.min(1, voiceOver.bgmVolume)),
          duckingEnabled: voiceOver.duckingEnabled,
          duckDb: voiceOver.duckDb,
          offsetSec: voiceOver.bgmOffsetSec,
          fadeInSec: voiceOver.bgmFadeInSec,
          fadeOutSec: voiceOver.bgmFadeOutSec,
          bedEndSec: voiceOver.bgmLoop ? lengthSec : Math.min(lengthSec, voiceOver.bgmOffsetSec + bgmBuf.duration),
        });
        gain.gain.setValueAtTime(points[0].gain, 0);
        for (let i = 1; i < points.length; i++) {
          gain.gain.linearRampToValueAtTime(points[i].gain, points[i].time);
        }
        src.connect(gain);
        gain.connect(mixCtx.destination);
        const safeStart = Math.max(0, voiceOver.bgmOffsetSec);
        if (voiceOver.bgmLoop) src.start(safeStart, 0, Math.max(0.05, lengthSec - safeStart));
        else src.start(safeStart);
        const rendered = await mixCtx.startRendering();
        const wav = encodeStereoPcm16Wav(
          rendered.getChannelData(0),
          rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0),
          rendered.sampleRate
        );
        const url = URL.createObjectURL(wav);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${sanitizeFileName(projectName)}_bed_stem.wav`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setTimelineStatus({ text: `Exported ducked music bed stem (${lengthSec.toFixed(1)}s stereo WAV).` });
      }
    } catch (err: any) {
      setTimelineStatus({
        text: err?.message || `Failed exporting ${stem.toUpperCase()} stem.`,
        isError: true,
      });
    } finally {
      setIsExportingStem(null);
    }
  };

  const handleImportSubtitles = async (file: File, mode: 'replace' | 'append' = 'replace') => {
    try {
      const text = await file.text();
      const cues = parseSubtitleFile(text);
      if (cues.length === 0) {
        setTimelineStatus({
          text: `No valid SRT/VTT captions found in "${file.name}".`,
          isError: true,
        });
        return;
      }
      const nextTracks: TimelineTrackData[] =
        mode === 'replace'
          ? []
          : tracks.map((t) => ({
              ...t,
              clips: t.clips.map((c) => ({ ...c })),
            }));
      const findOrCreateTrack = (speakerName: string): TimelineTrackData => {
        const existing = nextTracks.find(
          (t) => t.name.toLowerCase() === speakerName.toLowerCase()
        );
        if (existing) return existing;
        const created: TimelineTrackData = {
          id: `track_${Date.now()}_${nextTracks.length}_${Math.random().toString(36).slice(2, 6)}`,
          name: speakerName,
          voiceId: pickReadyDefaultVoice(voicePool, '', nextTracks.length, [
            'edge-tts',
            'piper-tts',
            'kokoro',
            'qwen3-tts',
          ]),
          color: pickTimelineColor(nextTracks.length),
          volume: 0.9,
          pan: 0,
          isMuted: false,
          isSoloed: false,
          clips: [],
        };
        nextTracks.push(created);
        return created;
      };
      let defaultTrack: TimelineTrackData | undefined =
        nextTracks.find((t) => t.id === activeTrackId) || nextTracks[0];
      const getDefaultTrack = (): TimelineTrackData => {
        if (!defaultTrack) {
          defaultTrack = findOrCreateTrack('Narrator');
        }
        return defaultTrack;
      };

      for (const cue of cues) {
        const target = cue.speaker ? findOrCreateTrack(cue.speaker) : getDefaultTrack();
        target.clips.push({
          id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          startSec: cue.startSec,
          durationSec: cue.targetDurationSec,
          targetDurationSec: cue.targetDurationSec,
          text: cue.text,
          voiceId: target.voiceId,
          speed: 1.0,
          pinnedStart: true,
          isSynthesized: false,
          audioRev: 0,
        });
      }
      dispatch(
        replaceAllTracks({
          tracks: nextTracks,
          activeTrackId: (defaultTrack || nextTracks[0]).id,
        })
      );
      setTimelineStatus({
        text: `Imported ${cues.length} timed cue${cues.length === 1 ? '' : 's'} from "${file.name}".`,
      });
    } catch (err: any) {
      setTimelineStatus({
        text: `Failed importing captions: ${err?.message || err}`,
        isError: true,
      });
    }
  };

  const handleExportSubtitles = (format: 'srt' | 'vtt') => {
    const content = format === 'srt' ? buildSrtFromTracks(tracks) : buildVttFromTracks(tracks);
    if (!content.trim() || (format === 'vtt' && content.trim() === 'WEBVTT')) {
      setTimelineStatus({ text: 'No unmuted clips to export captions for.', isError: true });
      return;
    }
    const blob = new Blob([content], {
      type: format === 'srt' ? 'application/x-subrip;charset=utf-8' : 'text/vtt;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeFileName(projectName)}.${format}`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setTimelineStatus({ text: `Exported ${format.toUpperCase()} captions.` });
  };

  const handleFitClipToCue = (track: TimelineTrackData, clip: TimelineClipData) => {
    if (!clip.targetDurationSec) return;
    const hasLocalAudio =
      clip.isSynthesized &&
      (hydratedClipIds.has(clip.id) || hydratedClipIds.has(getClipAudioSourceId(clip)));
    if (hasLocalAudio) {
      const baseDur =
        typeof clip.sourceDurationSec === 'number' &&
        clip.sourceDurationSec > 0 &&
        !getClipSourceOffsetSec(clip)
          ? clip.sourceDurationSec
          : clip.durationSec * (clip.fitStretch ?? 1);
      const localFit = computeLocalStretchFit(
        baseDur,
        clip.targetDurationSec,
        clip.fitStretch ?? 1
      );
      if (!localFit.canAutoFit) return;
      dispatch(
        setClipFitStretch({
          trackId: track.id,
          clipId: clip.id,
          fitStretch: localFit.suggestedStretch,
        })
      );
      const estDur = Math.max(0.3, Math.round((baseDur / localFit.suggestedStretch) * 10) / 10);
      setTimelineStatus({
        text: `Time-stretched locally to ${localFit.suggestedStretch.toFixed(2)}x (~${estDur.toFixed(1)}s, pitch preserved — no re-synthesis).`,
      });
      return;
    }
    const fit = computeCueFit(clip.durationSec, clip.targetDurationSec, clip.speed ?? 1);
    if (!fit.canAutoFit) return;
    dispatch(
      updateClip({
        fromTrackId: track.id,
        clipId: clip.id,
        speed: fit.suggestedSpeed,
      })
    );
    setTimelineStatus({
      text: `Adjusted clip speed to ${fit.suggestedSpeed.toFixed(2)}x to fit ${clip.targetDurationSec.toFixed(1)}s cue — click play/render to update audio.`,
    });
  };

  const handleFitAllOverruns = () => {
    let stretched = 0;
    let adjusted = 0;
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (!clip.targetDurationSec) continue;
        const hasLocalAudio =
          clip.isSynthesized &&
          (hydratedClipIds.has(clip.id) || hydratedClipIds.has(getClipAudioSourceId(clip)));
        if (hasLocalAudio) {
          const baseDur =
            typeof clip.sourceDurationSec === 'number' &&
            clip.sourceDurationSec > 0 &&
            !getClipSourceOffsetSec(clip)
              ? clip.sourceDurationSec
              : clip.durationSec * (clip.fitStretch ?? 1);
          const localFit = computeLocalStretchFit(
            baseDur,
            clip.targetDurationSec,
            clip.fitStretch ?? 1
          );
          if (localFit.status === 'overrun' && localFit.canAutoFit) {
            dispatch(
              setClipFitStretch({
                trackId: track.id,
                clipId: clip.id,
                fitStretch: localFit.suggestedStretch,
              })
            );
            stretched += 1;
          }
        } else {
          const fit = computeCueFit(clip.durationSec, clip.targetDurationSec, clip.speed ?? 1);
          if (fit.status === 'overrun' && fit.canAutoFit) {
            dispatch(
              updateClip({
                fromTrackId: track.id,
                clipId: clip.id,
                speed: fit.suggestedSpeed,
              })
            );
            adjusted += 1;
          }
        }
      }
    }
    if (stretched === 0 && adjusted === 0) {
      setTimelineStatus({ text: 'All overrun cues are already at maximum safe fit speed.' });
      return;
    }
    const parts: string[] = [];
    if (stretched > 0) parts.push(`${stretched} stretched locally (pitch preserved)`);
    if (adjusted > 0) parts.push(`${adjusted} speed-adjusted for next render`);
    setTimelineStatus({ text: `Fit all: ${parts.join(', ')}.` });
  };

  const handleCancelExportMp4 = () => {
    mp4AbortRef.current?.abort();
  };

  const handleExportMp4 = async () => {
    if (!videoFile) return;
    mp4AbortRef.current?.abort();
    const controller = new AbortController();
    mp4AbortRef.current = controller;
    setIsExportingMp4(true);
    setMp4Progress({ stage: 'uploading', percent: 0 });
    try {
      let masterBlob = masterBlobRef.current;
      if (!masterBlob || isMasterDirty) {
        const renderedUrl = await handleRenderMaster();
        if (controller.signal.aborted || !renderedUrl || !masterBlobRef.current) return;
        masterBlob = masterBlobRef.current;
      }
      const srtContent = includeSubtitles ? buildSrtFromTracks(tracksRef.current) : '';
      const subtitlesBlob =
        includeSubtitles && srtContent.trim()
          ? new Blob([srtContent], { type: 'application/x-subrip;charset=utf-8' })
          : null;
      setTimelineStatus({
        text: subtitlesBlob
          ? 'Uploading & muxing MP4 with embedded softsub captions…'
          : 'Uploading & muxing voice-over into MP4 with FFmpeg…',
      });
      const mp4Blob = await api.muxVideoVoiceOver({
        video: videoFile,
        audio: masterBlob,
        subtitles: subtitlesBlob,
        mode: voiceOver.exportMode,
        originalVolume: voiceOver.videoMuted ? 0 : voiceOver.videoOriginalVolume,
        signal: controller.signal,
        onUploadProgress: (percent) => {
          setMp4Progress((prev) => ({
            stage: percent >= 100 ? 'muxing' : prev?.stage ?? 'uploading',
            percent,
          }));
        },
        onStageChange: (stage) => {
          setMp4Progress((prev) => ({ stage, percent: prev?.percent ?? 0 }));
        },
      });
      const url = URL.createObjectURL(mp4Blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${sanitizeFileName(projectName)}-voiceover.mp4`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      setTimelineStatus({
        text: subtitlesBlob
          ? 'Exported MP4 voice-over video with softsub captions.'
          : 'Exported MP4 voice-over video.',
      });
    } catch (err: any) {
      if (isAbortError(err)) {
        setTimelineStatus({ text: 'MP4 export cancelled.' });
      } else {
        setTimelineStatus({
          text: err?.message || 'MP4 export failed — verify FFmpeg is installed.',
          isError: true,
        });
      }
    } finally {
      if (mp4AbortRef.current === controller) {
        mp4AbortRef.current = null;
      }
      setIsExportingMp4(false);
      setMp4Progress(null);
    }
  };

  const handleConfirmEdgeCloud = () => {
    acknowledgeEdgeCloud();
    setShowEdgeConsent(false);
    const action = pendingEdgeActionRef.current;
    pendingEdgeActionRef.current = null;
    action?.();
  };

  const handleToggleTransportPlay = async () => {
    stopLiveBgmPreview();
    // Never let the single-clip auditioner and the master mix play together.
    if (clipAudioRef.current || playingClipId) {
      auditionTokenRef.current += 1;
      stopClipAudio();
    }
    const el = masterAudioRef.current;
    if (isPlaying && el && !el.paused) {
      el.pause();
      return;
    }
    if (masterAudioUrl && !isMasterDirty && el) {
      try {
        if (el.ended) el.currentTime = 0;
        else if (Number.isFinite(el.duration) && currentTimeSec < el.duration) {
          el.currentTime = Math.max(0, currentTimeSec);
        }
        await el.play();
      } catch (err: any) {
        setTimelineStatus({ text: `Playback error: ${err?.message || err}`, isError: true });
      }
      return;
    }
    requestMasterRender(true);
  };

  const handleAuditionSingleClip = async (track: TimelineTrackData, clip: TimelineClipData) => {
    const isSameClipPlaying =
      playingClipId === clip.id &&
      clipAudioRef.current !== null &&
      !clipAudioRef.current.paused;
    const isSameClipSynthesizing =
      synthesizingClipIds.has(clip.id) && auditionAbortRef.current !== null;
    // Clicking the active clip toggles playback (or cancels in-flight synthesis).
    if (isSameClipPlaying || isSameClipSynthesizing) {
      auditionTokenRef.current += 1;
      stopClipAudio();
      setTimelineStatus(null);
      return;
    }
    if (isEdgeCloudVoice(clip.voiceId || track.voiceId) && !hasEdgeCloudAcknowledgment()) {
      pendingEdgeActionRef.current = () => void handleAuditionSingleClip(track, clip);
      setShowEdgeConsent(true);
      return;
    }

    // Stop any previously auditioning clip and invalidate its pending result.
    stopLiveBgmPreview();
    auditionTokenRef.current += 1;
    const token = auditionTokenRef.current;
    stopClipAudio();
    if (masterAudioRef.current && !masterAudioRef.current.paused) {
      masterAudioRef.current.pause();
    }
    setPendingMasterAutoPlay(false);
    const controller = new AbortController();
    auditionAbortRef.current = controller;
    const clipFingerprint = clipAudioFingerprint(clip);
    const hadSavedAudio =
      clip.isSynthesized &&
      (hydratedClipIds.has(clip.id) || hydratedClipIds.has(getClipAudioSourceId(clip)));
    setPlayingClipId(clip.id);
    setTimelineStatus({
      text: hadSavedAudio
        ? `Loading saved clip (${track.name})…`
        : `Synthesizing clip (${track.name})…`,
    });
    try {
      const blob = await synthesizeAndPersistClip(track, clip, controller.signal);
      if (token !== auditionTokenRef.current || controller.signal.aborted) return;
      const current = findCurrentClip(tracksRef.current, clip.id);
      if (!current || clipAudioFingerprint(current.clip) !== clipFingerprint) {
        setPlayingClipId(null);
        setTimelineStatus({ text: 'Clip changed before playback — play again.', isError: true });
        return;
      }
      let playableBlob = blob;
      if (current.clip.fitStretch && Math.abs(current.clip.fitStretch - 1) > 0.01) {
        try {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
          const ctx = new AudioCtx();
          try {
            const decoded = await ctx.decodeAudioData((await blob.arrayBuffer()).slice(0));
            const offsetFrames = Math.min(
              decoded.length,
              Math.max(0, Math.round(getClipSourceOffsetSec(current.clip) * decoded.sampleRate))
            );
            const stretched = wsolaTimeStretch(
              decoded.getChannelData(0).subarray(offsetFrames),
              decoded.sampleRate,
              current.clip.fitStretch
            );
            playableBlob = encodeMonoPcm16Wav(stretched, decoded.sampleRate);
          } finally {
            ctx.close().catch(() => {});
          }
        } catch (stretchErr: any) {
          console.error('Failed to locally time-stretch clip audio:', stretchErr);
          stopClipAudio();
          setTimelineStatus({
            text: `Could not stretch clip audio: ${stretchErr?.message || stretchErr}`,
            isError: true,
          });
          return;
        }
      } else if (clipHasAudioWindow(current.clip)) {
        try {
          playableBlob = await extractClipWindowBlob(
            blob,
            getClipSourceOffsetSec(current.clip),
            current.clip.durationSec
          );
        } catch (sliceErr: any) {
          console.error('Failed to slice cached clip audio for playback:', sliceErr);
          stopClipAudio();
          setTimelineStatus({
            text: `Could not decode cached clip audio: ${sliceErr?.message || sliceErr}`,
            isError: true,
          });
          return;
        }
      }
      const clipUrl = URL.createObjectURL(playableBlob);
      clipAudioUrlRef.current = clipUrl;
      const audio = new Audio(clipUrl);
      audio.volume = Math.max(0, Math.min(1, current.track.volume));
      clipAudioRef.current = audio;
      audio.onended = () => {
        if (clipAudioRef.current !== audio) return;
        clipAudioRef.current = null;
        if (clipAudioUrlRef.current === clipUrl) clipAudioUrlRef.current = null;
        URL.revokeObjectURL(clipUrl);
        setPlayingClipId((cur) => (cur === clip.id ? null : cur));
      };
      audio.onerror = () => {
        if (clipAudioRef.current !== audio) return;
        clipAudioRef.current = null;
        if (clipAudioUrlRef.current === clipUrl) clipAudioUrlRef.current = null;
        URL.revokeObjectURL(clipUrl);
        setPlayingClipId((cur) => (cur === clip.id ? null : cur));
        setTimelineStatus({ text: `Could not play clip (${track.name}).`, isError: true });
      };
      await audio.play();
      if (
        token !== auditionTokenRef.current ||
        clipAudioRef.current !== audio ||
        controller.signal.aborted
      ) {
        audio.pause();
        if (clipAudioRef.current === audio) {
          clipAudioRef.current = null;
          if (clipAudioUrlRef.current === clipUrl) clipAudioUrlRef.current = null;
          URL.revokeObjectURL(clipUrl);
        }
        return;
      }
      setTimelineStatus(null);
    } catch (err: any) {
      if (token !== auditionTokenRef.current) return;
      stopClipAudio();
      if (isAbortError(err)) {
        setTimelineStatus(null);
      } else {
        setTimelineStatus({ text: err?.message || 'Clip synthesis failed', isError: true });
      }
    } finally {
      if (auditionAbortRef.current === controller) {
        auditionAbortRef.current = null;
      }
    }
  };

  const handleDownloadClip = async (track: TimelineTrackData, clip: TimelineClipData) => {
    const fingerprint = clipAudioFingerprint(clip);
    const sourceId = getClipAudioSourceId(clip);
    const blob =
      getCachedClipAudioBlob(sourceId, fingerprint, clip.isSynthesized) ||
      (await loadClipAudioBlob(sourceId, fingerprint, clip.isSynthesized));
    if (!blob) {
      setTimelineStatus({ text: 'Render the clip first to download WAV.', isError: true });
      return;
    }
    let outputBlob = blob;
    if (clipHasAudioWindow(clip)) {
      try {
        outputBlob = await extractClipWindowBlob(
          blob,
          getClipSourceOffsetSec(clip),
          clip.durationSec
        );
      } catch (err: any) {
        console.error('Failed to slice cached clip audio for download:', err);
        setTimelineStatus({
          text: `Could not export trimmed clip: ${err?.message || err}`,
          isError: true,
        });
        return;
      }
    }
    const url = URL.createObjectURL(outputBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeFileName(projectName)}_${sanitizeFileName(track.name)}_${clip.startSec.toFixed(1)}s.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setTimelineStatus({
      text: clipHasAudioWindow(clip)
        ? `Downloaded trimmed clip WAV (${clip.durationSec.toFixed(1)}s, sliced locally — no re-synthesis).`
        : 'Downloaded clip WAV.',
    });
  };

  const handleAddTrack = (customName?: string) => {
    const newIdx = tracks.length + 1;
    const newTrack: TimelineTrackData = {
      id: generateCryptoSafeId('track'),
      name: customName?.trim() || `Character ${newIdx}`,
      voiceId: pickReadyDefaultVoice(voicePool, '', tracks.length, [
        'edge-tts',
        'piper-tts',
        'kokoro',
        'qwen3-tts',
      ]),
      color: pickTimelineColor(tracks.length),
      volume: 0.85,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      clips: [],
    };
    dispatch(addTrack(newTrack));
    return newTrack;
  };

  const handleConfirmDeleteTrack = (track: TimelineTrackData) => {
    if (playingClipId && track.clips.some((c) => c.id === playingClipId)) {
      auditionTokenRef.current += 1;
      stopClipAudio();
    }
    if (editingClip?.fromTrackId === track.id) closeClipEditor();
    dispatch(deleteTrack(track.id));
    setConfirmDeleteTrackId(null);
  };

  const handleAddClip = (trackId: string) => {
    const trimmed = newClipText.trim();
    if (!trimmed) return;
    let targetTrack = tracks.find((t) => t.id === trackId) || tracks[0];
    if (!targetTrack) {
      targetTrack = handleAddTrack('Narrator');
    }

    const startSec = computeNextClipStart(
      tracks,
      targetTrack.id,
      currentTimeSec,
      autoSequence,
      gapSec
    );
    const clip: TimelineClipData = {
      id: generateCryptoSafeId('clip'),
      startSec,
      durationSec: estimateClipDurationSec(trimmed, 1.0),
      text: trimmed,
      voiceId: targetTrack.voiceId,
      speed: 1.0,
      isSynthesized: false,
    };
    dispatch(addClip({ trackId: targetTrack.id, clip }));
    setNewClipText('');
    addSelectionRef.current = { start: 0, end: 0 };
    setAddSelection({ start: 0, end: 0 });
    setTagMenuDismissed(false);
    setAddTagActiveIndex(0);
  };

  const handleDeleteClip = (trackId: string, clipId: string) => {
    // Keep the cached blob so Undo can restore the rendered clip immediately.
    if (playingClipId === clipId) {
      auditionTokenRef.current += 1;
      stopClipAudio();
    }
    if (editingClip?.clipId === clipId) closeClipEditor();
    dispatch(deleteClip({ trackId, clipId }));
    setTimelineStatus({ text: 'Clip deleted — Ctrl+Z restores it with cached audio.' });
  };

  const closeClipEditor = () => {
    editSelectionRef.current = null;
    setEditingClip(null);
    setEditTagMenuDismissed(false);
    setEditTagActiveIndex(0);
  };

  const openClipEditor = (trackId: string, clip: TimelineClipData) => {
    const cursor = clip.text.length;
    editSelectionRef.current = { start: cursor, end: cursor };
    setEditSelection({ start: cursor, end: cursor });
    setEditTagMenuDismissed(false);
    setEditTagActiveIndex(0);
    setEditingClip({
      fromTrackId: trackId,
      toTrackId: trackId,
      clipId: clip.id,
      text: clip.text,
      startSec: String(clip.startSec),
      speed: String(clip.speed ?? 1.0),
    });
    window.requestAnimationFrame(() => {
      const input = editInputRef.current;
      if (!input) return;
      input.focus();
      const end = input.value.length;
      input.setSelectionRange(end, end);
      editSelectionRef.current = { start: end, end };
      setEditSelection({ start: end, end });
    });
  };

  const handleSaveClipEdit = () => {
    if (!editingClip) return;
    const trimmed = editingClip.text.trim();
    if (!trimmed) return;
    const nextStart = Math.max(0, Math.round((parseFloat(editingClip.startSec) || 0) * 10) / 10);
    const parsedSpeed = parseFloat(editingClip.speed);
    const nextSpeed = Number.isFinite(parsedSpeed)
      ? Math.max(0.5, Math.min(2.0, Math.round(parsedSpeed * 20) / 20))
      : 1.0;

    const fromTrack = tracks.find((t) => t.id === editingClip.fromTrackId);
    const origClip = fromTrack?.clips.find((c) => c.id === editingClip.clipId);
    const willInvalidate = Boolean(
      origClip &&
        (origClip.text !== trimmed ||
          Math.abs((origClip.speed ?? 1.0) - nextSpeed) > 1e-3 ||
          editingClip.toTrackId !== editingClip.fromTrackId)
    );
    if (willInvalidate) {
      // Keep the previous rendered blob keyed by its old fingerprint so Undo
      // can reuse it without re-synthesizing. Only the visible waveform resets.
      if (playingClipId === editingClip.clipId) {
        auditionTokenRef.current += 1;
        stopClipAudio();
      }
      setClipWaveforms((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          if (key === editingClip.clipId || key.startsWith(`${editingClip.clipId}::`)) {
            delete next[key];
          }
        }
        return next;
      });
    }

    dispatch(
      updateClip({
        fromTrackId: editingClip.fromTrackId,
        toTrackId: editingClip.toTrackId,
        clipId: editingClip.clipId,
        text: trimmed,
        startSec: nextStart,
        speed: nextSpeed,
      })
    );
    closeClipEditor();
  };

  const isClipSourceAvailable = useCallback((clip: TimelineClipData): boolean => {
    if (!clip.isSynthesized) return false;
    const sourceId = getClipAudioSourceId(clip);
    return (
      hydratedClipIdsRef.current.has(sourceId) ||
      hydratedClipIdsRef.current.has(clip.id) ||
      Boolean(clipWaveformsRef.current[clipWaveformCacheKey(clip)]) ||
      Boolean(getCachedClipAudioBlob(sourceId, clipAudioFingerprint(clip), true))
    );
  }, []);

  const markClipIdsHydrated = (ids: string[]) => {
    if (ids.length === 0) return;
    setHydratedClipIds((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const id of ids) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const handleSplitAtPlayhead = (targetTrackId?: string, targetClipId?: string) => {
    const info =
      targetTrackId && targetClipId
        ? findCurrentClip(tracks, targetClipId)
        : splitCandidate;
    if (!info) {
      setTimelineStatus({
        text: 'Place the playhead inside a clip to split.',
        isError: true,
      });
      return;
    }
    const newClipId = generateCryptoSafeId('clip');
    const split = splitClipAtTime(info.clip, currentTimeSec, newClipId);
    if (!split) {
      setTimelineStatus({
        text: 'Playhead is too close to the clip edge to split.',
        isError: true,
      });
      return;
    }
    if (playingClipId === info.clip.id) {
      auditionTokenRef.current += 1;
      stopClipAudio();
    }
    dispatch(
      splitClip({
        trackId: info.track.id,
        clipId: info.clip.id,
        atSec: currentTimeSec,
        newClipId,
      })
    );
    if (isClipSourceAvailable(info.clip)) markClipIdsHydrated([newClipId]);
    setTimelineStatus({
      text: `Split at ${currentTimeSec.toFixed(2)}s — both parts share cached audio.`,
    });
  };

  const handleDuplicateClip = (targetTrackId?: string, targetClipId?: string) => {
    const clipId = targetClipId ?? selectedClipId;
    if (!clipId) return;
    const info =
      targetTrackId && targetClipId
        ? findCurrentClip(tracks, clipId)
        : selectedClipInfo;
    if (!info) {
      setTimelineStatus({ text: 'Select a clip to duplicate.', isError: true });
      return;
    }
    const newClipId = generateCryptoSafeId('clip');
    dispatch(
      duplicateClip({
        trackId: info.track.id,
        clipId: info.clip.id,
        newClipId,
      })
    );
    if (isClipSourceAvailable(info.clip)) markClipIdsHydrated([newClipId]);
    setTimelineStatus({
      text: `Duplicated clip at ${(info.clip.startSec + info.clip.durationSec).toFixed(
        2
      )}s — cached audio reused.`,
    });
  };

  const handleCopyClip = (targetTrackId?: string, targetClipId?: string): boolean => {
    const clipId = targetClipId ?? selectedClipId;
    if (!clipId) return false;
    const info =
      targetTrackId && targetClipId
        ? findCurrentClip(tracks, clipId)
        : selectedClipInfo;
    if (!info) return false;
    setClipClipboard({ ...info.clip });
    setTimelineStatus({
      text: 'Clip copied — Ctrl+V pastes at the playhead with cached audio.',
    });
    return true;
  };

  const handleCutClip = (targetTrackId?: string, targetClipId?: string) => {
    const clipId = targetClipId ?? selectedClipId;
    if (!clipId) return;
    const info =
      targetTrackId && targetClipId
        ? findCurrentClip(tracks, clipId)
        : selectedClipInfo;
    if (!info) return;
    setClipClipboard({ ...info.clip });
    handleDeleteClip(info.track.id, info.clip.id);
    setTimelineStatus({
      text: 'Clip cut — Ctrl+V pastes at playhead, Ctrl+Z restores it.',
    });
  };

  const handlePasteClip = (targetTrackId?: string) => {
    if (!clipClipboard) {
      setTimelineStatus({ text: 'Nothing copied yet — select a clip and press Ctrl+C.', isError: true });
      return;
    }
    const targetTrack =
      (targetTrackId ? tracks.find((t) => t.id === targetTrackId) : undefined) ||
      selectedClipInfo?.track ||
      tracks.find((t) => t.id === activeTrackId) ||
      tracks[0];
    if (!targetTrack) {
      setTimelineStatus({
        text: 'Add a character track before pasting a clip.',
        isError: true,
      });
      return;
    }
    const newClipId = generateCryptoSafeId('clip');
    const sourceId = getClipAudioSourceId(clipClipboard);
    const pasted: TimelineClipData = {
      ...clipClipboard,
      id: newClipId,
      startSec: Math.max(0, Math.round(currentTimeSec * 100) / 100),
      pinnedStart: true,
      sourceAudioClipId: sourceId,
      sourceDurationSec: getClipSourceDurationSec(clipClipboard),
    };
    if (!pasted.sourceAudioClipId || pasted.sourceAudioClipId === pasted.id) {
      delete pasted.sourceAudioClipId;
    }
    if (!Number.isFinite(pasted.sourceOffsetSec) || (pasted.sourceOffsetSec ?? 0) <= 0) {
      delete pasted.sourceOffsetSec;
    }
    dispatch(addClip({ trackId: targetTrack.id, clip: pasted }));
    if (isClipSourceAvailable(clipClipboard)) markClipIdsHydrated([newClipId]);
    setTimelineStatus({
      text: `Pasted clip at ${pasted.startSec.toFixed(2)}s on ${targetTrack.name} — cached audio reused.`,
    });
  };

  const handleTrimToPlayhead = (
    edge: 'start' | 'end',
    targetTrackId?: string,
    targetClipId?: string
  ) => {
    const clipId = targetClipId ?? selectedClipId;
    if (!clipId) return;
    const info =
      targetTrackId && targetClipId
        ? findCurrentClip(tracks, clipId)
        : selectedClipInfo;
    if (!info) return;
    const deltaSec =
      edge === 'start'
        ? currentTimeSec - info.clip.startSec
        : currentTimeSec - (info.clip.startSec + info.clip.durationSec);
    const next = trimClipWindow(info.clip, edge, deltaSec);
    if (!next) {
      setTimelineStatus({
        text: 'Playhead must be inside the clip and leave at least 0.15s.',
        isError: true,
      });
      return;
    }
    if (playingClipId === info.clip.id) {
      auditionTokenRef.current += 1;
      stopClipAudio();
    }
    dispatch(
      trimClip({
        trackId: info.track.id,
        clipId: info.clip.id,
        edge,
        deltaSec,
      })
    );
    setTimelineStatus({
      text: `Trimmed clip ${edge} to ${currentTimeSec.toFixed(2)}s — cached audio reused.`,
    });
  };

  const handleImportScript = () => {
    const parsed = parseDialogueScript(scriptDraft, tracks[0]?.name || 'Narrator');
    if (parsed.length === 0) {
      setTimelineStatus({ text: 'No dialogue lines found in script.', isError: true });
      return;
    }

    let workingTracks: TimelineTrackData[] =
      scriptMode === 'replace'
        ? []
        : tracks.map((t) => ({ ...t, clips: [...t.clips] }));

    if (scriptMode === 'replace') {
      // Keep IndexedDB cached audio versions so Undo can restore rendered
      // clips after an accidental replace without re-synthesizing.
      clearMasterAudioUrl();
      setClipWaveforms({});
      setHydratedClipIds(new Set());
    }

    const byName = new Map(workingTracks.map((t) => [t.name.toLowerCase(), t]));
    let cursor =
      scriptMode === 'replace' || workingTracks.every((t) => t.clips.length === 0)
        ? 0.2
        : Math.max(...workingTracks.flatMap((t) => t.clips.map((c) => c.startSec + c.durationSec))) +
          gapSec;

    for (const line of parsed) {
      const key = line.speaker.toLowerCase();
      let track = byName.get(key);
      if (!track) {
        const idx = workingTracks.length;
        track = {
          id: generateCryptoSafeId('track'),
          name: line.speaker,
          voiceId: pickReadyDefaultVoice(voicePool, '', idx, [
            'edge-tts',
            'piper-tts',
            'kokoro',
            'qwen3-tts',
          ]),
          color: pickTimelineColor(idx),
          volume: 0.85,
          pan: 0,
          isMuted: false,
          isSoloed: false,
          clips: [],
        };
        workingTracks.push(track);
        byName.set(key, track);
      }
      const dur = estimateClipDurationSec(line.text, 1.0);
      track.clips.push({
        id: generateCryptoSafeId('clip'),
        startSec: Math.round(cursor * 10) / 10,
        durationSec: dur,
        text: line.text,
        voiceId: track.voiceId,
        speed: 1.0,
        isSynthesized: false,
      });
      cursor += dur + gapSec;
    }

    dispatch(
      replaceAllTracks({
        tracks: workingTracks,
        activeTrackId: workingTracks[0]?.id || '',
      })
    );
    setShowScriptModal(false);
    setTimelineStatus({
      text: `Imported ${parsed.length} line(s) across ${workingTracks.length} character(s).`,
    });
  };

  const handleExportProjectJson = () => {
    const json = serializeTimelineProject({
      version: 1,
      projectName,
      zoomPxPerSec,
      autoSequence,
      gapSec,
      activeTrackId,
      tracks,
    });
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeFileName(projectName)}.voxforge-story.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setShowProjectMenu(false);
    setTimelineStatus({ text: 'Project JSON exported.' });
  };

  const handleImportProjectFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = deserializeTimelineProject(text);
      if (!parsed) {
        setTimelineStatus({ text: 'Invalid story project JSON file.', isError: true });
        return;
      }
      // Imported JSON does not bundle audio blobs; mark clips pending honestly
      const cleanTracks = parsed.tracks.map((t) => ({
        ...t,
        clips: t.clips.map((c) => ({ ...c, isSynthesized: false, audioRev: 0 })),
      }));
      clearMasterAudioUrl();
      setClipWaveforms({});
      setHydratedClipIds(new Set());
      dispatch(
        replaceAllTracks({
          tracks: cleanTracks,
          projectName: parsed.projectName,
          activeTrackId: parsed.activeTrackId,
        })
      );
      dispatch(setZoomPxPerSec(parsed.zoomPxPerSec));
      dispatch(setAutoSequence(parsed.autoSequence));
      dispatch(setGapSec(parsed.gapSec));
      setShowProjectMenu(false);
      setTimelineStatus({
        text: `Loaded "${parsed.projectName}" (${cleanTracks.length} character(s)). Click Render all to generate audio.`,
      });
    } catch (err: any) {
      setTimelineStatus({
        text: `Could not open project file: ${err?.message || err}`,
        isError: true,
      });
    }
  };

  const handleNewEmptyProject = () => {
    clearMasterAudioUrl();
    setClipWaveforms({});
    setHydratedClipIds(new Set());
    dispatch(replaceAllTracks({ tracks: [], projectName: 'New Story', activeTrackId: '' }));
    setShowProjectMenu(false);
    setTimelineStatus({ text: 'Started empty story project.' });
  };

  const handleLoadDemoProject = () => {
    clearMasterAudioUrl();
    setClipWaveforms({});
    setHydratedClipIds(new Set());
    const demo = buildDemoTimelineTracks(voices);
    dispatch(
      replaceAllTracks({
        tracks: demo,
        projectName: 'Demo Story',
        activeTrackId: demo[0]?.id || '',
      })
    );
    setShowProjectMenu(false);
    setTimelineStatus({ text: 'Loaded sample dialogue.' });
  };

  const voiceOptions: StudioSelectOption<string>[] = sortVoicesFavoritesFirst(
    voicePool,
    favoriteVoiceIds
  ).map((v) => ({
    value: v.id,
    label: v.name,
    sublabel:
      v.engine_id === 'qwen3-tts'
        ? 'Studio Clone'
        : v.engine_id === 'piper-tts'
        ? 'Offline Piper'
        : v.engine_id === 'kokoro'
        ? 'Offline Kokoro'
        : v.engine_id === 'edge-tts'
        ? 'Cloud Edge'
        : v.engine_id === 'openai-router'
        ? 'Requires API Key'
        : v.engine_id,
    badge: v.language,
    keywords: `${v.engine_id} ${v.language}`,
    favorite: favoriteVoiceIds.includes(v.id),
  }));

  const trackSelectOptions: StudioSelectOption<string>[] = tracks.map((t) => ({
    value: t.id,
    label: t.name,
    badge: `${t.clips.length}`,
  }));

  const formatPanLabel = (pan: number) => {
    if (Math.abs(pan) < 0.05) return 'C';
    return pan < 0 ? `L${Math.round(Math.abs(pan) * 100)}` : `R${Math.round(pan * 100)}`;
  };

  const addSelectionCollapsed = addSelection.start === addSelection.end;
  const openCueQuery =
    !tagMenuDismissed && addSelectionCollapsed
      ? findOpenCueTagQuery(newClipText, addSelection.start)
      : null;
  const timelineTagSuggestions = openCueQuery
    ? filterCueTagSuggestions(openCueQuery.query, TIMELINE_TAG_SUGGESTIONS)
    : [];
  const addTagMenuKey = openCueQuery ? `${openCueQuery.tokenStart}:${openCueQuery.query}` : '';
  const activeAddTagIndex =
    timelineTagSuggestions.length > 0
      ? Math.max(0, Math.min(timelineTagSuggestions.length - 1, addTagActiveIndex))
      : 0;

  useEffect(() => {
    setAddTagActiveIndex(0);
  }, [addTagMenuKey]);

  const editSelectionCollapsed = editSelection.start === editSelection.end;
  const openEditCueQuery =
    editingClip && !editTagMenuDismissed && editSelectionCollapsed
      ? findOpenCueTagQuery(editingClip.text, editSelection.start)
      : null;
  const editTagSuggestions = openEditCueQuery
    ? filterCueTagSuggestions(openEditCueQuery.query, TIMELINE_TAG_SUGGESTIONS)
    : [];
  const editTagMenuKey = openEditCueQuery
    ? `${openEditCueQuery.tokenStart}:${openEditCueQuery.query}`
    : '';
  const activeEditTagIndex =
    editTagSuggestions.length > 0
      ? Math.max(0, Math.min(editTagSuggestions.length - 1, editTagActiveIndex))
      : 0;

  useEffect(() => {
    setEditTagActiveIndex(0);
  }, [editTagMenuKey]);

  const syncAddSelection = (next: { start: number; end: number }) => {
    addSelectionRef.current = next;
    setAddSelection(next);
  };

  const syncEditSelection = (next: { start: number; end: number }) => {
    editSelectionRef.current = next;
    setEditSelection(next);
  };

  const getCurrentAddSelection = () => {
    const el = addInputRef.current;
    const active = el && document.activeElement === el ? el : null;
    return readInputSelection(active, addSelectionRef.current, newClipText.length);
  };

  const getCurrentEditSelection = () => {
    if (!editingClip) return { start: 0, end: 0 };
    const el = editInputRef.current;
    const active = el && document.activeElement === el ? el : null;
    return readInputSelection(active, editSelectionRef.current, editingClip.text.length);
  };

  const applyTimelineTagSuggestion = (tag: string) => {
    const sel = getCurrentAddSelection();
    const { text: nextText, cursor } = applyTimelineTag(newClipText, tag, sel);
    syncAddSelection({ start: cursor, end: cursor });
    setNewClipText(nextText);
    setTagMenuDismissed(true);
    window.requestAnimationFrame(() => {
      const target = addInputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(cursor, cursor);
    });
  };

  const handleInsertTagIntoAdd = (tag: string) => {
    const sel = getCurrentAddSelection();
    const { text: nextText, cursor } = applyTimelineTag(newClipText, tag, sel);
    syncAddSelection({ start: cursor, end: cursor });
    setNewClipText(nextText);
    setTagMenuDismissed(true);
    window.requestAnimationFrame(() => {
      const target = addInputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(cursor, cursor);
    });
  };

  const applyEditTagSuggestion = (tag: string) => {
    if (!editingClip) return;
    const sel = getCurrentEditSelection();
    const { text: nextText, cursor } = applyTimelineTag(editingClip.text, tag, sel);
    syncEditSelection({ start: cursor, end: cursor });
    setEditingClip({ ...editingClip, text: nextText });
    setEditTagMenuDismissed(true);
    window.requestAnimationFrame(() => {
      const target = editInputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(cursor, cursor);
    });
  };

  const handleInsertTagIntoEdit = (tag: string) => {
    if (!editingClip) return;
    const sel = getCurrentEditSelection();
    const { text: nextText, cursor } = applyTimelineTag(editingClip.text, tag, sel);
    syncEditSelection({ start: cursor, end: cursor });
    setEditingClip({ ...editingClip, text: nextText });
    setEditTagMenuDismissed(true);
    window.requestAnimationFrame(() => {
      const target = editInputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(cursor, cursor);
    });
  };

  const handleAddInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const total = timelineTagSuggestions.length;
    if (total > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAddTagActiveIndex((activeAddTagIndex + 1) % total);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAddTagActiveIndex((activeAddTagIndex - 1 + total) % total);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setTagMenuDismissed(true);
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        const picked = timelineTagSuggestions[activeAddTagIndex];
        if (picked) applyTimelineTagSuggestion(picked);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const picked = timelineTagSuggestions[activeAddTagIndex];
        if (picked) applyTimelineTagSuggestion(picked);
        return;
      }
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddClip(activeTrackId);
    }
  };

  const handleEditInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const total = editTagSuggestions.length;
    if (total > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setEditTagActiveIndex((activeEditTagIndex + 1) % total);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setEditTagActiveIndex((activeEditTagIndex - 1 + total) % total);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setEditTagMenuDismissed(true);
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        const picked = editTagSuggestions[activeEditTagIndex];
        if (picked) applyEditTagSuggestion(picked);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const picked = editTagSuggestions[activeEditTagIndex];
        if (picked) applyEditTagSuggestion(picked);
        return;
      }
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSaveClipEdit();
    }
    if (e.key === 'Escape') closeClipEditor();
  };

  const renderStageLabel = !renderProgress
    ? ''
    : renderProgress.mode === 'clips'
    ? 'Synthesizing pending clip voices'
    : renderProgress.stage === 'loading'
    ? 'Loading saved clip audio'
    : renderProgress.stage === 'synthesizing'
    ? 'Synthesizing pending clip voices'
    : renderProgress.stage === 'mixing'
    ? 'Mixing active tracks offline'
    : 'Encoding stereo WAV master';

  // Editor keyboard shortcuts (ignored while typing in fields or when a modal is open).
  useEffect(() => {
    if (!hydrated) return;
    const onKey = (e: KeyboardEvent) => {
      if (showScriptModal || showEdgeConsent || showProjectMenu || contextMenu) return;
      const target = e.target as HTMLElement | null;
      const editable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (editable) return;
      if (editingClip) {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeClipEditor();
        }
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) dispatch(redo());
        else dispatch(undo());
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        dispatch(redo());
        return;
      }
      if (mod && e.key.toLowerCase() === 'd') {
        if (!selectedClipId) return;
        e.preventDefault();
        handleDuplicateClip();
        return;
      }
      if (mod && e.key.toLowerCase() === 'c') {
        if (!selectedClipId) return;
        e.preventDefault();
        handleCopyClip();
        return;
      }
      if (mod && e.key.toLowerCase() === 'x') {
        if (!selectedClipId) return;
        e.preventDefault();
        handleCutClip();
        return;
      }
      if (mod && e.key.toLowerCase() === 'v') {
        if (!clipClipboard) return;
        e.preventDefault();
        handlePasteClip();
        return;
      }
      if (mod || e.altKey) return;
      const isInteractive = Boolean(
        target &&
          typeof target.closest === 'function' &&
          target.closest('button, a, [role="button"], [role="slider"]')
      );
      if (e.key.toLowerCase() === 's' && !isInteractive) {
        if (!splitCandidate) return;
        e.preventDefault();
        handleSplitAtPlayhead();
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        if (isInteractive) return;
        e.preventDefault();
        void handleToggleTransportPlay();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (isInteractive || !selectedClipId) return;
        const current = findCurrentClip(tracksRef.current, selectedClipId);
        if (!current) return;
        e.preventDefault();
        handleDeleteClip(current.track.id, selectedClipId);
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (isInteractive) return;
        e.preventDefault();
        const step = e.shiftKey ? 1 : 0.1;
        const delta = e.key === 'ArrowLeft' ? -step : step;
        setCurrentTimeSec((prev) => {
          const next = Math.max(
            0,
            Math.min(totalDurationSec, Math.round((prev + delta) * 10) / 10)
          );
          const audio = masterAudioRef.current;
          if (audio && Number.isFinite(audio.duration)) {
            audio.currentTime = Math.min(audio.duration, next);
          }
          return next;
        });
        return;
      }
      if (e.key === 'Home') {
        if (isInteractive) return;
        e.preventDefault();
        setCurrentTimeSec(0);
        if (masterAudioRef.current) masterAudioRef.current.currentTime = 0;
        return;
      }
      if (e.key === 'End') {
        if (isInteractive) return;
        e.preventDefault();
        setCurrentTimeSec(totalDurationSec);
        const audio = masterAudioRef.current;
        if (audio && Number.isFinite(audio.duration)) {
          audio.currentTime = audio.duration;
        }
        return;
      }
      if (e.key === 'Escape') {
        dispatch(selectClip(null));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    hydrated,
    showScriptModal,
    showEdgeConsent,
    showProjectMenu,
    contextMenu,
    editingClip,
    selectedClipId,
    clipClipboard,
    splitCandidate,
    totalDurationSec,
    dispatch,
    handleDeleteClip,
    handleToggleTransportPlay,
    handleDuplicateClip,
    handleCopyClip,
    handleCutClip,
    handlePasteClip,
    handleSplitAtPlayhead,
  ]);
  const renderPercent = renderProgress
    ? timelineProgressPercent(
        renderProgress.mode,
        renderProgress.stage,
        renderProgress.done,
        renderProgress.total
      )
    : 0;

  return (
    <div className="flex-1 flex flex-col h-full bg-app text-content select-none overflow-hidden">
      {/* Master Transport Toolbar */}
      <div className="min-h-[52px] py-2 border-b border-line bg-surface px-3 sm:px-4 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="p-1.5 rounded bg-elevated border border-line text-content-muted shrink-0">
              <Layers className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Story project name"
                  value={projectName}
                  onChange={(e) => dispatch(setProjectName(e.target.value))}
                  className="bg-transparent text-sm font-semibold text-content focus:outline-none focus:underline w-36 sm:w-44 truncate select-text"
                />
                <span className="vf-chip font-mono text-2xs shrink-0">
                  {renderedClipsCount}/{totalClipsCount} saved
                </span>
              </div>
              <p className="text-2xs text-content-secondary truncate hidden sm:block">
                {isSimpleMode
                  ? 'Scenes auto-save locally across sessions.'
                  : 'Story timeline auto-saves locally across sessions.'}
              </p>
            </div>
          </div>

          {/* Transport Controls */}
          <div className="flex items-center gap-2 bg-well px-2.5 py-1 rounded border border-line shrink-0">
            <button
              type="button"
              onClick={() => void handleToggleTransportPlay()}
              disabled={isRenderingMaster || totalClipsCount === 0}
              className="p-1.5 rounded bg-brand hover:brightness-110 text-ink-1000 transition-[filter] disabled:opacity-40"
              title={isPlaying ? 'Pause' : 'Play multi-track mix'}
              aria-label={isPlaying ? 'Pause timeline mix' : 'Play timeline mix'}
            >
              {isPlaying ? (
                <Pause className="w-3.5 h-3.5 fill-current" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" />
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                masterAudioRef.current?.pause();
                setIsPlaying(false);
                setCurrentTimeSec(0);
                if (masterAudioRef.current) masterAudioRef.current.currentTime = 0;
              }}
              className="p-1.5 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors"
              title="Return to zero"
              aria-label="Return playhead to zero"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>

            <div className="flex items-center gap-1.5 pl-2 text-xs text-content font-mono border-l border-line vf-tnum">
              <Clock className="w-3.5 h-3.5 text-content-muted" />
              <span>{formatTimecode(currentTimeSec)}</span>
              <span className="text-content-muted">/</span>
              <span className="text-content-secondary">{formatTimecode(totalDurationSec)}</span>
            </div>
          </div>

          {/* Clip Editing Toolbar */}
          <div
            role="toolbar"
            aria-label="Clip editing"
            data-testid="timeline-edit-toolbar"
            className="flex items-center gap-1 bg-well px-1.5 py-1 rounded border border-line shrink-0"
          >
            <span
              data-testid="timeline-edit-selection"
              className="hidden md:inline-block px-1.5 text-2xs font-mono text-content-muted vf-tnum whitespace-nowrap"
            >
              {selectedClipInfo
                ? `Clip ${selectedClipInfo.clip.startSec.toFixed(1)}–${(
                    selectedClipInfo.clip.startSec + selectedClipInfo.clip.durationSec
                  ).toFixed(1)}s`
                : 'No clip'}
            </span>
            <button
              type="button"
              onClick={() => handleSplitAtPlayhead()}
              disabled={!splitCandidate}
              aria-label="Split clip at playhead"
              title="Split clip at playhead (S) · reuses cached audio"
              className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors disabled:opacity-30"
            >
              <Scissors className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handleDuplicateClip()}
              disabled={!selectedClipInfo}
              aria-label="Duplicate selected clip"
              title="Duplicate clip (Ctrl+D) · reuses cached audio"
              className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors disabled:opacity-30"
            >
              <CopyPlus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handleCopyClip()}
              disabled={!selectedClipInfo}
              aria-label="Copy selected clip"
              title="Copy clip (Ctrl+C)"
              className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors disabled:opacity-30"
            >
              <Copy className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => handlePasteClip()}
              disabled={!clipClipboard}
              aria-label="Paste clip at playhead"
              title={
                clipClipboard
                  ? 'Paste clip at playhead (Ctrl+V) · reuses cached audio'
                  : 'Copy or cut a clip first (Ctrl+C / Ctrl+X)'
              }
              className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors disabled:opacity-30"
            >
              <ClipboardPaste className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (!selectedClipInfo) return;
                handleDeleteClip(selectedClipInfo.track.id, selectedClipInfo.clip.id);
              }}
              disabled={!selectedClipInfo}
              aria-label="Delete selected clip"
              title="Delete clip (Del)"
              className="p-1 rounded text-content-secondary hover:text-danger hover:bg-elevated transition-colors disabled:opacity-30"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Right Action Bar */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {!isSimpleMode && (
            <div className="hidden xl:flex items-center gap-1 text-xs text-content-secondary vf-tnum mr-1">
              <button
                type="button"
                onClick={() => dispatch(setZoomPxPerSec(zoomPxPerSec - 10))}
                aria-label="Zoom out timeline"
                className="w-6 h-6 flex items-center justify-center rounded bg-elevated hover:bg-line text-content border border-line transition-colors"
              >
                -
              </button>
              <span className="w-9 text-center font-mono text-2xs">{zoomPxPerSec}px</span>
              <button
                type="button"
                onClick={() => dispatch(setZoomPxPerSec(zoomPxPerSec + 10))}
                aria-label="Zoom in timeline"
                className="w-6 h-6 flex items-center justify-center rounded bg-elevated hover:bg-line text-content border border-line transition-colors"
              >
                +
              </button>
            </div>
          )}

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => dispatch(undo())}
              disabled={historyPast.length === 0}
              aria-label="Undo timeline change"
              title="Undo (Ctrl+Z)"
              className="p-1.5 rounded bg-elevated border border-line text-content-secondary hover:text-content hover:bg-line transition-colors disabled:opacity-35"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => dispatch(redo())}
              disabled={historyFuture.length === 0}
              aria-label="Redo timeline change"
              title="Redo (Ctrl+Shift+Z / Ctrl+Y)"
              className="p-1.5 rounded bg-elevated border border-line text-content-secondary hover:text-content hover:bg-line transition-colors disabled:opacity-35"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => dispatch(setVoiceOverState({ panelOpen: !voiceOver.panelOpen }))}
            aria-pressed={voiceOver.panelOpen}
            className={`vf-btn h-8 whitespace-nowrap text-xs ${
              voiceOver.panelOpen ? 'vf-tint-brand' : ''
            }`}
            title="Show or hide Voice-Over panel (video preview, SRT/VTT, music bed ducking, MP4 export)"
          >
            <Film className="w-3.5 h-3.5 text-content-muted" />
            <span>Voice-Over</span>
            {overrunCount > 0 && (
              <span className="text-2xs font-mono text-warning vf-tnum">({overrunCount})</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowScriptModal(true)}
            className="vf-btn h-8 whitespace-nowrap text-xs"
            title="Paste multi-character dialogue script"
          >
            <FileText className="w-3.5 h-3.5 text-content-muted" />
            <span>Paste script</span>
          </button>

          <button
            type="button"
            onClick={() => handleAddTrack()}
            className="vf-btn h-8 whitespace-nowrap text-xs"
          >
            <Plus className="w-3.5 h-3.5 text-content-muted" />
            <span>Add character</span>
          </button>

          {!isSimpleMode && (
            <button
              type="button"
              onClick={() => dispatch(autoArrangeAllTracks(undefined))}
              disabled={totalClipsCount < 2}
              className="vf-btn h-8 whitespace-nowrap text-xs disabled:opacity-40"
              title="Sequence all clips cleanly with conversational gaps (no overlap)"
            >
              <AlignLeft className="w-3.5 h-3.5 text-content-muted" />
              <span className="hidden md:inline">Auto-arrange</span>
            </button>
          )}

          <button
            type="button"
            onClick={requestRenderAllClips}
            disabled={isRenderingMaster || renderedClipsCount === totalClipsCount}
            className="vf-btn h-8 whitespace-nowrap text-xs disabled:opacity-40"
            title="Generate and save all pending clips to local storage"
          >
            <Sparkles className="w-3.5 h-3.5 text-brand" />
            <span>Render all</span>
          </button>

          <button
            type="button"
            onClick={() => requestMasterRender(false)}
            disabled={isRenderingMaster || totalClipsCount === 0}
            className={`vf-btn h-8 whitespace-nowrap text-xs font-medium disabled:opacity-40 ${
              masterAudioUrl && isMasterDirty ? 'vf-tint-brand' : 'vf-btn-primary'
            }`}
          >
            <Download className="w-3.5 h-3.5" />
            <span>
              {isRenderingMaster
                ? 'Rendering…'
                : masterAudioUrl && isMasterDirty
                ? 'Update master WAV'
                : 'Render master WAV'}
            </span>
          </button>

          {/* Project menu */}
          {!isSimpleMode && (
          <div className="relative" ref={projectMenuRef}>
            <button
              type="button"
              onClick={() => setShowProjectMenu((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={showProjectMenu}
              className="vf-btn h-8 px-2.5 text-xs"
              title="Project actions"
              aria-label="Project menu"
            >
              <FolderOpen className="w-3.5 h-3.5 text-content-muted" />
            </button>
            {showProjectMenu && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-1 w-48 rounded-md bg-surface border border-line-strong shadow-elev2 p-1 z-50 text-xs space-y-0.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleExportProjectJson}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-content-secondary hover:text-content hover:bg-elevated"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Save project JSON</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => projectFileInputRef.current?.click()}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-content-secondary hover:text-content hover:bg-elevated"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>Open project JSON…</span>
                </button>
                <div className="border-t border-line my-1" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleLoadDemoProject}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-content-secondary hover:text-content hover:bg-elevated"
                >
                  <Layers className="w-3.5 h-3.5" />
                  <span>Load sample story</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleNewEmptyProject}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-danger hover:bg-danger/10"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear project</span>
                </button>
              </div>
            )}
            <input
              ref={projectFileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={(e) => void handleImportProjectFile(e)}
              className="hidden"
            />
          </div>
          )}
        </div>
      </div>

      {/* Insert Line Quick Bar */}
      <div className="px-3 sm:px-4 py-2 bg-well border-b border-line space-y-1.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 shrink-0">
            <StudioSelect
              aria-label="Character track to insert the dialogue line into"
              value={activeTrackId}
              onChange={(id) => dispatch(setActiveTrackId(id))}
              options={trackSelectOptions}
              placeholder="No characters"
              searchable={tracks.length > 6}
              size="sm"
              className="w-36 sm:w-44"
            />
            <button
              type="button"
              onClick={() => handleAddTrack()}
              title="Add new character track"
              aria-label="Quick add character"
              className="vf-icon-btn w-8 h-8 border border-line bg-surface"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="relative flex-1 min-w-[200px]">
            <input
              ref={addInputRef}
              type="text"
              role="combobox"
              aria-label="Dialogue line to add"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={timelineTagSuggestions.length > 0}
              aria-controls="timeline-tag-suggestions"
              aria-activedescendant={
                timelineTagSuggestions.length > 0
                  ? `timeline-tag-suggestions-option-${activeAddTagIndex}`
                  : undefined
              }
              data-testid="timeline-clip-input"
              value={newClipText}
              onChange={(e) => {
                setNewClipText(e.target.value);
                setTagMenuDismissed(false);
                syncAddSelection({
                  start: e.target.selectionStart ?? e.target.value.length,
                  end: e.target.selectionEnd ?? e.target.value.length,
                });
              }}
              onSelect={(e) => {
                syncAddSelection(
                  readInputSelection(e.currentTarget, null, e.currentTarget.value.length)
                );
              }}
              onKeyUp={(e) => {
                syncAddSelection(
                  readInputSelection(e.currentTarget, null, e.currentTarget.value.length)
                );
              }}
              onClick={(e) => {
                syncAddSelection(
                  readInputSelection(e.currentTarget, null, e.currentTarget.value.length)
                );
              }}
              onBlur={(e) => {
                addSelectionRef.current = readInputSelection(
                  e.currentTarget,
                  null,
                  e.currentTarget.value.length
                );
                setAddSelection(addSelectionRef.current);
                setTagMenuDismissed(true);
              }}
              onKeyDown={handleAddInputKeyDown}
              placeholder={
                isSimpleMode
                  ? 'Type a line… click a Cue chip or type [ for emotion tags'
                  : 'Type dialogue line… click a Cue chip or type [ for emotion tags'
              }
              className="vf-input w-full h-8 px-3 text-xs select-text"
            />
            {timelineTagSuggestions.length > 0 && (
              <TimelineTagSuggestions
                id="timeline-tag-suggestions"
                testId="timeline-tag-suggestions"
                suggestions={timelineTagSuggestions}
                activeIndex={activeAddTagIndex}
                onActiveIndexChange={setAddTagActiveIndex}
                onPick={applyTimelineTagSuggestion}
              />
            )}
          </div>

          {!isSimpleMode && (
            <button
              type="button"
              onClick={() => dispatch(setAutoSequence(!autoSequence))}
              aria-pressed={autoSequence}
              className={`vf-btn h-8 px-2.5 text-2xs font-mono whitespace-nowrap ${
                autoSequence ? 'vf-tint-brand' : 'text-content-muted'
              }`}
              title={
                autoSequence
                  ? 'New lines automatically follow the end of the conversation'
                  : 'New lines append on the selected track at playhead'
              }
            >
              {autoSequence ? 'Auto-sequence' : 'Track-append'}
            </button>
          )}

          <button
            type="button"
            onClick={() => handleAddClip(activeTrackId)}
            disabled={!newClipText.trim()}
            className="vf-btn vf-btn-primary h-8 px-3 text-xs shrink-0 disabled:opacity-40"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add clip</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          {!isSimpleMode && (
            <TimelineCueChipRow
              onInsert={handleInsertTagIntoAdd}
              label="Cues"
              ariaLabel={`Insert emotion or delivery cue at cursor (${PARALINGUISTIC_TAG_CHIPS.length} supported; select text and click [whisper] to wrap)`}
              testIdPrefix="timeline-chip"
            />
          )}

          {!isSimpleMode && (
            <div
              className="hidden lg:flex items-center gap-1.5 ml-auto text-2xs font-mono text-content-muted"
              aria-label="Timeline keyboard shortcuts"
            >
              <kbd className="px-1 py-0.5 rounded bg-surface border border-line">Space</kbd>
              <span>Play</span>
              <kbd className="px-1 py-0.5 rounded bg-surface border border-line">←/→</kbd>
              <span>Scrub</span>
              <kbd className="px-1 py-0.5 rounded bg-surface border border-line">Del</kbd>
              <span>Remove</span>
              <kbd className="px-1 py-0.5 rounded bg-surface border border-line">S</kbd>
              <span>Split</span>
              <kbd className="px-1 py-0.5 rounded bg-surface border border-line">Ctrl+D</kbd>
              <span>Duplicate</span>
              <kbd className="px-1 py-0.5 rounded bg-surface border border-line">Ctrl+Z</kbd>
              <span>Undo</span>
            </div>
          )}

          {timelineStatus && (
            <div className="flex items-center gap-2 min-w-0">
              <span
                role={timelineStatus.isError ? 'alert' : 'status'}
                className={`vf-chip font-mono text-2xs truncate max-w-[380px] ${
                  timelineStatus.isError ? 'vf-tint-danger' : 'vf-chip-success'
                }`}
              >
                {timelineStatus.text}
              </span>
            </div>
          )}
        </div>
      </div>

      {isRenderingMaster && renderProgress && (
        <div className="px-3 sm:px-4 py-2.5 bg-surface border-b border-line shrink-0">
          <div className="max-w-[1400px] mx-auto">
            <GenerationProgress
              title={renderProgress.mode === 'master' ? 'Rendering master WAV' : 'Rendering clips'}
              stageLabel={renderStageLabel}
              detail={renderProgress.itemLabel}
              completed={renderProgress.done}
              total={renderProgress.total}
              percent={renderPercent}
              elapsedSecs={renderElapsedSecs}
              unitLabel="clips"
              onCancel={handleCancelRender}
              testId="timeline-progress"
            />
          </div>
        </div>
      )}

      {/* Inline Clip Editor Bar */}
      {editingClip && (
        <div className="px-3 sm:px-4 py-2 bg-surface border-b border-brand/40 space-y-2 text-xs shrink-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <span className="inline-flex items-center gap-1.5 text-2xs font-mono text-brand shrink-0">
              <Edit3 className="w-3.5 h-3.5" />
              Editing clip
            </span>
            <StudioSelect
              aria-label="Character speaker for clip"
              value={editingClip.toTrackId}
              onChange={(toTrackId) => setEditingClip({ ...editingClip, toTrackId })}
              options={trackSelectOptions}
              searchable={false}
              size="sm"
              className="w-36"
            />
            <div className="relative flex-1 basis-56 min-w-[200px]">
              <input
                ref={editInputRef}
                type="text"
                role="combobox"
                aria-label="Edit clip dialogue"
                aria-autocomplete="list"
                aria-haspopup="listbox"
                aria-expanded={editTagSuggestions.length > 0}
                aria-controls="timeline-edit-tag-suggestions"
                aria-activedescendant={
                  editTagSuggestions.length > 0
                    ? `timeline-edit-tag-suggestions-option-${activeEditTagIndex}`
                    : undefined
                }
                data-testid="timeline-edit-clip-input"
                value={editingClip.text}
                onChange={(e) => {
                  setEditingClip({ ...editingClip, text: e.target.value });
                  setEditTagMenuDismissed(false);
                  syncEditSelection({
                    start: e.target.selectionStart ?? e.target.value.length,
                    end: e.target.selectionEnd ?? e.target.value.length,
                  });
                }}
                onSelect={(e) => {
                  syncEditSelection(
                    readInputSelection(e.currentTarget, null, e.currentTarget.value.length)
                  );
                }}
                onKeyUp={(e) => {
                  syncEditSelection(
                    readInputSelection(e.currentTarget, null, e.currentTarget.value.length)
                  );
                }}
                onClick={(e) => {
                  syncEditSelection(
                    readInputSelection(e.currentTarget, null, e.currentTarget.value.length)
                  );
                }}
                onBlur={(e) => {
                  const next = readInputSelection(
                    e.currentTarget,
                    null,
                    e.currentTarget.value.length
                  );
                  editSelectionRef.current = next;
                  setEditSelection(next);
                  setEditTagMenuDismissed(true);
                }}
                onKeyDown={handleEditInputKeyDown}
                placeholder="Clip dialogue — type [ for emotion cues"
                className="vf-input w-full h-8 px-2.5 text-xs select-text"
              />
              {editTagSuggestions.length > 0 && (
                <TimelineTagSuggestions
                  id="timeline-edit-tag-suggestions"
                  testId="timeline-edit-tag-suggestions"
                  suggestions={editTagSuggestions}
                  activeIndex={activeEditTagIndex}
                  onActiveIndexChange={setEditTagActiveIndex}
                  onPick={applyEditTagSuggestion}
                />
              )}
            </div>
            {!isSimpleMode && (
              <>
                <label className="flex items-center gap-1.5 text-2xs font-mono text-content-muted whitespace-nowrap shrink-0">
                  <span>Start</span>
                  <input
                    type="number"
                    aria-label="Clip start time in seconds"
                    step="0.1"
                    min="0"
                    value={editingClip.startSec}
                    onChange={(e) => setEditingClip({ ...editingClip, startSec: e.target.value })}
                    className="vf-input w-16 h-8 px-2 text-2xs font-mono vf-tnum select-text"
                  />
                  <span>s</span>
                </label>
                <label className="flex items-center gap-1.5 text-2xs font-mono text-content-muted whitespace-nowrap shrink-0">
                  <span>Speed</span>
                  <input
                    type="number"
                    aria-label="Clip speaking speed"
                    step="0.05"
                    min="0.5"
                    max="2.0"
                    value={editingClip.speed}
                    onChange={(e) => setEditingClip({ ...editingClip, speed: e.target.value })}
                    className="vf-input w-16 h-8 px-2 text-2xs font-mono vf-tnum select-text"
                  />
                  <span>x</span>
                </label>
              </>
            )}
            <div className="flex items-center gap-1.5 shrink-0 ml-auto">
              <button
                type="button"
                onClick={handleSaveClipEdit}
                className="vf-btn vf-btn-primary h-8 px-3 text-2xs"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Apply</span>
              </button>
              <button
                type="button"
                onClick={closeClipEditor}
                aria-label="Cancel clip edit"
                className="vf-btn h-8 px-2.5 text-2xs"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel</span>
              </button>
            </div>
          </div>
          <TimelineCueChipRow
            onInsert={handleInsertTagIntoEdit}
            label="Insert at cursor"
            ariaLabel="Insert emotion or delivery cue into the clip being edited"
            testIdPrefix="timeline-edit-chip"
          />
        </div>
      )}

      {voiceOver.panelOpen && (
        <VoiceOverPanel
          state={voiceOver}
          simpleMode={isSimpleMode}
          videoFile={videoFile}
          videoPreviewUrl={videoPreviewUrl}
          currentTimeSec={currentTimeSec}
          isPlaying={isPlaying}
          ffmpegAvailable={ffmpegAvailable}
          isExportingMp4={isExportingMp4}
          mp4Progress={mp4Progress}
          includeSubtitles={includeSubtitles}
          isExportingStem={isExportingStem}
          hasClips={totalClipsCount > 0}
          overrunCount={overrunCount}
          onUpdateState={(patch) => dispatch(setVoiceOverState(patch))}
          onPickVideoFile={handlePickVideoFile}
          onClearVideo={handleClearVideo}
          onPickBgmFile={(file) => void handlePickBgmFile(file)}
          onClearBgm={() => void handleClearBgm()}
          onImportSubtitles={(file, mode) => void handleImportSubtitles(file, mode)}
          onExportSubtitles={handleExportSubtitles}
          onExportStem={(stem) => void handleExportStem(stem)}
          onFitAllOverruns={handleFitAllOverruns}
          onToggleIncludeSubtitles={setIncludeSubtitles}
          onExportMp4={() => void handleExportMp4()}
          onCancelExportMp4={handleCancelExportMp4}
          onSeekFromVideo={(t) => {
            setCurrentTimeSec(t);
            if (masterAudioRef.current) masterAudioRef.current.currentTime = t;
          }}
          onClose={() => dispatch(setVoiceOverState({ panelOpen: false }))}
        />
      )}

      {/* Main Timeline Workspace */}
      {tracks.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center gap-4">
          <div className="p-3 rounded-lg bg-surface border border-line text-content-muted">
            <Layers className="w-6 h-6" />
          </div>
          <div className="space-y-1 max-w-md">
            <h2 className="text-sm font-semibold text-content">No character tracks yet</h2>
            <p className="text-xs text-content-secondary leading-relaxed">
              Add characters individually, paste a multi-speaker script (<code className="font-mono text-content">Speaker: Dialogue</code>), or
              load a sample conversation. Everything saves automatically on this device.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button type="button" onClick={() => handleAddTrack('Narrator')} className="vf-btn vf-btn-primary h-8 text-xs">
              <Plus className="w-3.5 h-3.5" />
              <span>Add character</span>
            </button>
            <button type="button" onClick={() => setShowScriptModal(true)} className="vf-btn h-8 text-xs">
              <FileText className="w-3.5 h-3.5" />
              <span>Paste script</span>
            </button>
            <button type="button" onClick={handleLoadDemoProject} className="vf-btn h-8 text-xs">
              <Layers className="w-3.5 h-3.5" />
              <span>Load sample story</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-auto bg-app relative vf-scroll">
          <div
            className="flex flex-col relative min-w-full"
            style={{ width: `${CONSOLE_WIDTH_PX + totalDurationSec * zoomPxPerSec}px` }}
          >
            {/* Sticky Ruler Row */}
            <div className="sticky top-0 z-30 flex h-8 border-b border-line bg-well shrink-0">
              <div
                className="sticky left-0 z-40 shrink-0 border-r border-line bg-surface px-3 flex items-center justify-between"
                style={{ width: `${CONSOLE_WIDTH_PX}px` }}
              >
                <span className="vf-label">Characters</span>
                <span className="text-2xs font-mono text-content-muted vf-tnum">
                  {tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}
                </span>
              </div>
              <div
                ref={rulerRef}
                role="slider"
                tabIndex={0}
                aria-label="Timeline playhead position"
                aria-valuemin={0}
                aria-valuemax={Math.round(totalDurationSec)}
                aria-valuenow={Math.round(currentTimeSec * 10) / 10}
                className="relative flex-1 cursor-ew-resize bg-well"
                style={{ width: `${totalDurationSec * zoomPxPerSec}px` }}
                onPointerDown={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const next = Math.max(0, Math.min(totalDurationSec, (e.clientX - rect.left) / zoomPxPerSec));
                  setCurrentTimeSec(Math.round(next * 20) / 20);
                  setIsScrubbingRuler(true);
                }}
              >
                {Array.from({ length: Math.ceil(totalDurationSec / 2) + 1 }).map((_, i) => {
                  const sec = i * 2;
                  return (
                    <div
                      key={sec}
                      className="absolute top-0 bottom-0 border-l border-line pl-1 text-2xs font-mono text-content-muted vf-tnum flex items-center pointer-events-none"
                      style={{ left: `${sec * zoomPxPerSec}px` }}
                    >
                      {sec}s
                    </div>
                  );
                })}
                {/* Playhead handle inside ruler */}
                <div
                  className="pointer-events-none absolute top-0 bottom-0 w-3 -translate-x-1/2 flex flex-col items-center z-40"
                  style={{ left: `${currentTimeSec * zoomPxPerSec}px` }}
                >
                  <div className="w-2.5 h-2.5 rounded-b-sm bg-brand shadow-elev1" />
                  <div className="flex-1 w-0.5 bg-brand" />
                </div>
              </div>
            </div>

            {/* Playhead Needle Overlay across all track lanes */}
            <div
              className="pointer-events-none absolute top-8 bottom-0 right-0 z-20 overflow-hidden"
              style={{ left: `${CONSOLE_WIDTH_PX}px` }}
            >
              <div
                className="absolute top-0 bottom-0 w-0.5 -translate-x-1/2 bg-brand/90"
                style={{ left: `${currentTimeSec * zoomPxPerSec}px` }}
              />
            </div>

            {/* Track Rows */}
            <div className="relative divide-y divide-line">
              {videoPreviewUrl && videoFile && (
                <VideoFilmstripTrack
                  consoleWidthPx={CONSOLE_WIDTH_PX}
                  zoomPxPerSec={zoomPxPerSec}
                  totalDurationSec={totalDurationSec}
                  videoPreviewUrl={videoPreviewUrl}
                  videoFileName={videoFile.name}
                  onSeek={(t) => {
                    setCurrentTimeSec(t);
                    if (masterAudioRef.current) masterAudioRef.current.currentTime = t;
                  }}
                />
              )}
              {tracks.map((track) => {
                const anySoloed = tracks.some((t) => t.isSoloed);
                const isInactive = anySoloed ? !track.isSoloed || track.isMuted : track.isMuted;
                const isTrackActiveNow =
                  (isPlaying &&
                    !isInactive &&
                    track.clips.some(
                      (c) =>
                        currentTimeSec >= c.startSec &&
                        currentTimeSec <= c.startSec + c.durationSec
                    )) ||
                  track.clips.some((c) => c.id === playingClipId);
                const meterDrive = isTrackActiveNow
                  ? track.volume * 0.82
                  : isInactive
                  ? 0
                  : track.clips.some((c) => c.isSynthesized)
                  ? 0.14
                  : 0;
                const isConfirmingDelete = confirmDeleteTrackId === track.id;

                return (
                  <div key={track.id} className="flex min-h-[118px]">
                    {/* Sticky Character Console Strip */}
                    <div
                      className={`sticky left-0 z-20 shrink-0 border-r border-line p-2.5 flex flex-col justify-between gap-2 transition-colors ${
                        activeTrackId === track.id ? 'bg-elevated/80' : 'bg-surface'
                      }`}
                      style={{ width: `${CONSOLE_WIDTH_PX}px` }}
                      onClick={() => dispatch(setActiveTrackId(track.id))}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              dispatch(
                                updateTrack({
                                  trackId: track.id,
                                  patch: { color: cycleTimelineColor(track.color) },
                                })
                              );
                            }}
                            className="w-3 h-3 rounded-full shrink-0 ring-1 ring-white/15 hover:scale-110 transition-transform"
                            style={{ backgroundColor: track.color }}
                            title="Cycle character color"
                            aria-label={`Change color for ${track.name}`}
                          />
                          <input
                            type="text"
                            aria-label={`Character name for ${track.name}`}
                            value={track.name}
                            onChange={(e) =>
                              dispatch(
                                updateTrack({
                                  trackId: track.id,
                                  patch: { name: e.target.value },
                                })
                              )
                            }
                            className="bg-transparent text-xs font-semibold text-content focus:outline-none w-full min-w-0 select-text"
                          />
                        </div>
                        <span className="text-2xs font-mono text-content-muted vf-tnum shrink-0">
                          {track.clips.length}
                        </span>
                        {isConfirmingDelete ? (
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleConfirmDeleteTrack(track);
                              }}
                              className="px-1.5 py-0.5 rounded bg-danger text-ink-1000 text-2xs font-semibold"
                              aria-label={`Confirm delete ${track.name}`}
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteTrackId(null);
                              }}
                              className="text-content-muted hover:text-content p-0.5"
                              aria-label="Cancel delete character"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (track.clips.length > 0) {
                                setConfirmDeleteTrackId(track.id);
                              } else {
                                handleConfirmDeleteTrack(track);
                              }
                            }}
                            className="text-content-muted hover:text-danger transition-colors p-0.5 shrink-0"
                            title="Delete character"
                            aria-label={`Delete ${track.name}`}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>

                      <StudioSelect
                        aria-label={`Voice for ${track.name}`}
                        size="sm"
                        searchable
                        searchPlaceholder="Filter voices…"
                        value={track.voiceId}
                        options={voiceOptions}
                        onChange={(nextVoice) => {
                          const sourceIds = track.clips.flatMap((c) => [c.id, getClipAudioSourceId(c)]);
                          if (sourceIds.length > 0) {
                            setClipWaveforms((prev) => {
                              const next = { ...prev };
                              for (const key of Object.keys(next)) {
                                if (
                                  sourceIds.some(
                                    (id) => key === id || key.startsWith(`${id}::`)
                                  )
                                ) {
                                  delete next[key];
                                }
                              }
                              return next;
                            });
                          }
                          dispatch(
                            updateTrack({
                              trackId: track.id,
                              patch: { voiceId: nextVoice },
                              invalidateClips: true,
                            })
                          );
                        }}
                      />

                      {!isSimpleMode && (
                        <>
                          <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-2">
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  dispatch(
                                    updateTrack({
                                      trackId: track.id,
                                      patch: { isMuted: !track.isMuted },
                                    })
                                  );
                                }}
                                className={`px-1.5 py-0.5 rounded text-2xs font-mono font-bold transition-colors border ${
                                  track.isMuted
                                    ? 'vf-tint-danger'
                                    : 'bg-elevated border-line text-content-secondary hover:text-content'
                                }`}
                                title="Mute"
                                aria-pressed={track.isMuted}
                              >
                                M
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  dispatch(
                                    updateTrack({
                                      trackId: track.id,
                                      patch: { isSoloed: !track.isSoloed },
                                    })
                                  );
                                }}
                                className={`px-1.5 py-0.5 rounded text-2xs font-mono font-bold transition-colors border ${
                                  track.isSoloed
                                    ? 'bg-brand border-brand text-ink-1000'
                                    : 'bg-elevated border-line text-content-secondary hover:text-content'
                                }`}
                                title="Solo"
                                aria-pressed={track.isSoloed}
                              >
                                S
                              </button>
                            </div>

                            <StudioFader
                              compact
                              label="Vol"
                              min={0}
                              max={1}
                              step={0.05}
                              defaultValue={0.85}
                              value={track.volume}
                              valueDisplay={`${Math.round(track.volume * 100)}%`}
                              onChange={(vol) =>
                                dispatch(updateTrack({ trackId: track.id, patch: { volume: vol } }))
                              }
                            />

                            <StudioFader
                              compact
                              label="Pan"
                              min={-1}
                              max={1}
                              step={0.05}
                              defaultValue={0}
                              value={track.pan}
                              valueDisplay={formatPanLabel(track.pan)}
                              onChange={(pan) =>
                                dispatch(updateTrack({ trackId: track.id, patch: { pan } }))
                              }
                            />
                          </div>

                          <VuMeter level={meterDrive} segments={14} />
                        </>
                      )}
                    </div>

                    {/* Clip Lane */}
                    <div
                      className={`relative flex-1 bg-app hover:bg-well/30 transition-opacity ${
                        isInactive ? 'opacity-40' : ''
                      }`}
                      style={{ width: `${totalDurationSec * zoomPxPerSec}px` }}
                      onPointerDown={() => dispatch(selectClip(null))}
                    >
                      {track.clips.map((clip) => {
                        const previewClip =
                          trimDrag && trimDrag.clipId === clip.id
                            ? trimClipWindow(trimDrag.initialClip, trimDrag.edge, trimDrag.deltaSec) ??
                              trimDrag.initialClip
                            : clip;
                        const clipLeft = previewClip.startSec * zoomPxPerSec;
                        const clipWidth = Math.max(56, previewClip.durationSec * zoomPxPerSec);
                        const sourcePeaks = clipWaveforms[clipWaveformCacheKey(previewClip)];
                        const peaks = sourcePeaks
                          ? slicePeakEnvelope(
                              sourcePeaks,
                              getClipSourceOffsetSec(previewClip),
                              previewClip.durationSec,
                              getClipSourceDurationSec(previewClip)
                            )
                          : undefined;
                        const isSynthesizing = synthesizingClipIds.has(clip.id);
                        const isSaved =
                          !isSynthesizing &&
                          clip.isSynthesized &&
                          (hydratedClipIds.has(clip.id) ||
                            hydratedClipIds.has(getClipAudioSourceId(clip)));
                        const overlapPartners = overlapConflicts.get(clip.id) ?? [];
                        const isOverlapping = overlapPartners.length > 0;
                        const isManualOverlap =
                          isOverlapping &&
                          (Boolean(clip.pinnedStart) ||
                            overlapPartners.some((id) => pinnedClipIds.has(id)));
                        const isSelected = selectedClipId === clip.id;

                        return (
                          <div
                            key={clip.id}
                            data-testid={`timeline-clip-${clip.id}`}
                            data-clip-id={clip.id}
                            data-overlap={isOverlapping ? (isManualOverlap ? 'manual' : 'auto') : undefined}
                            data-trimmed={clipHasAudioWindow(previewClip) ? 'true' : undefined}
                            data-source-offset={getClipSourceOffsetSec(previewClip)}
                            aria-selected={isSelected}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              dispatch(selectClip(clip.id));
                              setContextMenu({
                                x: Math.max(8, Math.min(e.clientX, window.innerWidth - 224)),
                                y: Math.max(8, Math.min(e.clientY, window.innerHeight - 460)),
                                trackId: track.id,
                                clipId: clip.id,
                              });
                            }}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              setContextMenu(null);
                              dispatch(selectClip(clip.id));
                              setDraggedClip({
                                trackId: track.id,
                                clipId: clip.id,
                                startX: e.clientX,
                                initialStartSec: clip.startSec,
                                moved: false,
                              });
                            }}
                            className={`group absolute top-2 bottom-2 rounded-md border bg-surface px-2.5 py-1.5 flex flex-col justify-between overflow-hidden transition-colors cursor-grab active:cursor-grabbing ${
                              trimDrag?.clipId === clip.id
                                ? 'ring-1 ring-brand border-brand z-20'
                                : draggedClip?.clipId === clip.id
                                ? 'ring-1 ring-brand border-brand z-20'
                                : isSelected
                                ? 'ring-2 ring-brand border-brand z-10'
                                : isManualOverlap
                                ? 'ring-1 ring-brand/60 border-brand/60'
                                : isOverlapping
                                ? 'ring-1 ring-warning/70 border-warning/70'
                                : playingClipId === clip.id
                                ? 'border-brand-strong'
                                : 'border-line hover:border-line-strong'
                            }`}
                            style={{
                              left: `${clipLeft}px`,
                              width: `${clipWidth}px`,
                              borderLeftWidth: '3px',
                              borderLeftColor: track.color,
                            }}
                          >
                            {isSelected && (
                              <>
                                <button
                                  type="button"
                                  data-trim-handle="start"
                                  data-testid={`timeline-trim-start-${clip.id}`}
                                  aria-label={`Trim start of clip ${clip.id}`}
                                  title="Drag to trim start (non-destructive — cached audio)"
                                  onPointerDown={(e) => {
                                    e.stopPropagation();
                                    e.preventDefault();
                                    setContextMenu(null);
                                    const drag = {
                                      trackId: track.id,
                                      clipId: clip.id,
                                      edge: 'start' as const,
                                      startX: e.clientX,
                                      initialClip: clip,
                                      deltaSec: 0,
                                    };
                                    trimDragRef.current = drag;
                                    setTrimDrag(drag);
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                  className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize bg-brand/80 hover:bg-brand border-r border-ink-1000/50 z-30"
                                />
                                <button
                                  type="button"
                                  data-trim-handle="end"
                                  data-testid={`timeline-trim-end-${clip.id}`}
                                  aria-label={`Trim end of clip ${clip.id}`}
                                  title="Drag to trim end (non-destructive — cached audio)"
                                  onPointerDown={(e) => {
                                    e.stopPropagation();
                                    e.preventDefault();
                                    setContextMenu(null);
                                    const drag = {
                                      trackId: track.id,
                                      clipId: clip.id,
                                      edge: 'end' as const,
                                      startX: e.clientX,
                                      initialClip: clip,
                                      deltaSec: 0,
                                    };
                                    trimDragRef.current = drag;
                                    setTrimDrag(drag);
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                  className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize bg-brand/80 hover:bg-brand border-l border-ink-1000/50 z-30"
                                />
                              </>
                            )}
                            <div className="flex items-center justify-between gap-1 text-2xs font-mono">
                              <span className="font-semibold truncate text-content vf-tnum flex items-center gap-1">
                                {isOverlapping &&
                                  (isManualOverlap ? (
                                    <Layers
                                      className="w-3 h-3 text-brand shrink-0"
                                      aria-label="Manually placed overlap (kept)"
                                    />
                                  ) : (
                                    <AlertTriangle
                                      className="w-3 h-3 text-warning shrink-0"
                                      aria-label="Overlaps another clip"
                                    />
                                  ))}
                                {clipHasAudioWindow(previewClip) && (
                                  <Scissors
                                    className="w-2.5 h-2.5 text-brand shrink-0"
                                    aria-label="Trimmed or split clip window (cached audio)"
                                  />
                                )}
                                {previewClip.startSec.toFixed(1)}s · {previewClip.durationSec.toFixed(1)}s
                              </span>
                              <div className="flex items-center gap-0.5 shrink-0">
                                <button
                                  type="button"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleAuditionSingleClip(track, clip);
                                  }}
                                  aria-label={`Play clip ${clip.id}`}
                                  className={`p-0.5 rounded transition-colors ${
                                    isSynthesizing || playingClipId === clip.id
                                      ? 'text-success'
                                      : 'text-content-muted hover:text-content'
                                  }`}
                                  title={
                                    isSynthesizing
                                      ? 'Synthesizing… click to cancel'
                                      : isSaved
                                      ? 'Play saved clip'
                                      : 'Generate & play clip'
                                  }
                                >
                                  {isSynthesizing ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : playingClipId === clip.id ? (
                                    <Pause className="w-3 h-3 fill-current" />
                                  ) : (
                                    <Play className="w-3 h-3 fill-current" />
                                  )}
                                </button>
                                {isSaved && (
                                  <button
                                    type="button"
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleDownloadClip(track, clip);
                                    }}
                                    aria-label={`Download clip ${clip.id}`}
                                    className="p-0.5 rounded text-content-muted hover:text-content transition-colors"
                                    title="Download clip WAV"
                                  >
                                    <Download className="w-3 h-3" />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openClipEditor(track.id, clip);
                                  }}
                                  aria-label={`Edit clip ${clip.id}`}
                                  className="p-0.5 rounded text-content-muted hover:text-content transition-colors"
                                  title="Edit line, speaker, start, or speed"
                                >
                                  <Edit3 className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteClip(track.id, clip.id);
                                  }}
                                  aria-label={`Delete clip ${clip.id}`}
                                  className="p-0.5 rounded text-content-muted hover:text-danger transition-colors"
                                  title="Remove line"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </div>
                            </div>

                            {peaks ? (
                              <svg
                                viewBox={`0 0 ${peaks.length * 2} 28`}
                                preserveAspectRatio="none"
                                className="w-full h-6 my-0.5 block"
                                aria-hidden="true"
                              >
                                <line
                                  x1="0"
                                  y1="14"
                                  x2={peaks.length * 2}
                                  y2="14"
                                  stroke="var(--vf-line)"
                                  strokeWidth="0.6"
                                />
                                {peaks.map((pk, idx) => {
                                  const h = Math.max(1.5, pk * 12.5);
                                  return (
                                    <line
                                      key={idx}
                                      x1={idx * 2 + 1}
                                      y1={14 - h}
                                      x2={idx * 2 + 1}
                                      y2={14 + h}
                                      stroke={track.color}
                                      strokeOpacity="0.85"
                                      strokeWidth="1.2"
                                      strokeLinecap="round"
                                    />
                                  );
                                })}
                              </svg>
                            ) : (
                              <p className="text-2xs text-content-secondary line-clamp-2 leading-tight">
                                <CueTaggedText text={clip.text} />
                              </p>
                            )}

                            <div className="flex items-center justify-between text-2xs font-mono gap-1 min-w-0 overflow-hidden">
                              <span
                                className={`truncate text-content-muted ${
                                  (clip.targetDurationSec || clip.fitStretch) && clipWidth < 155
                                    ? 'hidden'
                                    : ''
                                }`}
                              >
                                {peaks ? (
                                  <CueTaggedText text={clip.text} />
                                ) : (
                                  voiceById.get(clip.voiceId)?.name || 'Voice'
                                )}
                              </span>
                              <div className="flex items-center gap-1 shrink-0 ml-auto min-w-0">
                                {clip.fitStretch && Math.abs(clip.fitStretch - 1) > 0.01 && (
                                  <button
                                    type="button"
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      dispatch(
                                        setClipFitStretch({
                                          trackId: track.id,
                                          clipId: clip.id,
                                          fitStretch: 1.0,
                                        })
                                      );
                                      setTimelineStatus({ text: 'Reset local time-stretch to 1.00x.' });
                                    }}
                                    className="px-1 rounded border border-brand/50 bg-brand/10 text-brand hover:bg-brand/20 shrink-0"
                                    title={
                                      clip.targetDurationSec
                                        ? `Local pitch-preserving stretch (${clip.fitStretch.toFixed(2)}x) · target cue ${clip.targetDurationSec.toFixed(1)}s — click to reset`
                                        : 'Local pitch-preserving stretch active — click to reset to 1.00x'
                                    }
                                  >
                                    {clip.fitStretch.toFixed(1)}x×
                                  </button>
                                )}
                                {clip.targetDurationSec && (() => {
                                  const baseDur =
                                    typeof clip.sourceDurationSec === 'number' &&
                                    clip.sourceDurationSec > 0 &&
                                    !getClipSourceOffsetSec(clip)
                                      ? clip.sourceDurationSec
                                      : previewClip.durationSec * (clip.fitStretch ?? 1);
                                  const fit = computeLocalStretchFit(
                                    baseDur,
                                    clip.targetDurationSec,
                                    clip.fitStretch ?? 1
                                  );
                                  if (fit.status !== 'overrun') return null;
                                  const hideDeltaOnTinyStretched =
                                    clipWidth < 115 && Boolean(clip.fitStretch) && !fit.canAutoFit;
                                  if (hideDeltaOnTinyStretched) return null;
                                  return (
                                    <span className="inline-flex items-center gap-1 text-warning">
                                      <span title={`Exceeds ${clip.targetDurationSec.toFixed(1)}s caption cue`}>
                                        +{fit.deltaSec.toFixed(1)}s
                                      </span>
                                      {fit.canAutoFit && (
                                        <button
                                          type="button"
                                          onPointerDown={(e) => e.stopPropagation()}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleFitClipToCue(track, clip);
                                          }}
                                          className="px-1 rounded border border-warning/60 hover:bg-warning/20 text-warning"
                                          title={
                                            isSaved
                                              ? `Stretch locally to ${fit.suggestedStretch.toFixed(2)}x (pitch preserved, no re-synth)`
                                              : `Adjust speed to ${fit.suggestedStretch.toFixed(2)}x`
                                          }
                                        >
                                          Fit
                                        </button>
                                      )}
                                    </span>
                                  );
                                })()}
                                <span
                                  className={`inline-flex items-center gap-1 shrink-0 ${
                                    isSaved
                                      ? 'text-success'
                                      : isSynthesizing
                                      ? 'text-brand'
                                      : 'text-content-muted'
                                  }`}
                                title={
                                  isSynthesizing
                                    ? 'Generating audio now…'
                                    : isSaved
                                    ? `Audio cached locally (${clip.backend ? getEngineBackendDisplayName(clip.backend) : 'saved'})`
                                    : 'Not rendered yet'
                                }
                              >
                                <span
                                  className={`w-1.5 h-1.5 rounded-full ${
                                    isSaved
                                      ? 'bg-success'
                                      : isSynthesizing
                                      ? 'bg-brand animate-pulse'
                                      : 'bg-content-muted/50'
                                  }`}
                                />
                                <span className={clipWidth < 165 ? 'sr-only' : ''}>
                                  {isSynthesizing ? 'Synthesizing…' : isSaved ? 'Saved' : 'Pending'}
                                </span>
                              </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {voiceOver.bgmFileName && (
                <BgmTimelineTrack
                  consoleWidthPx={CONSOLE_WIDTH_PX}
                  zoomPxPerSec={zoomPxPerSec}
                  totalDurationSec={totalDurationSec}
                  voiceOver={voiceOver}
                  bgmDurationSec={bgmDurationSec}
                  bgmPeaks={bgmPeaks}
                  voiceRanges={activeVoiceRanges}
                  isActiveNow={(isPlaying || isLiveBgmPreviewing) && !voiceOver.bgmMuted}
                  isLivePreviewing={isLiveBgmPreviewing}
                  onToggleLivePreview={() => void handleToggleLiveBgmPreview()}
                  onUpdateState={(patch) => dispatch(setVoiceOverState(patch))}
                  onRemoveBgm={() => void handleClearBgm()}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Single Unified Master Mix Deck Bar */}
      {masterAudioUrl && (
        <div className="shrink-0 border-t border-line bg-surface px-3 sm:px-4 py-2">
          <audio
            ref={attachMasterAudio}
            src={masterAudioUrl}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => {
              setIsPlaying(false);
              setCurrentTimeSec(0);
            }}
            onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
            className="hidden"
            preload="metadata"
          />
          <StudioAudioDeck
            audioElement={masterAudioEl}
            src={masterAudioUrl}
            isPlaying={isPlaying}
            label={`Master Mix · ${projectName}`}
            meta={isMasterDirty ? 'Timeline changed — render to update master' : '24kHz Stereo WAV'}
            downloadName={`${sanitizeFileName(projectName)}_master_mix.wav`}
            compact
          />
        </div>
      )}

      {/* Clip Context Menu */}
      {contextMenu &&
        (() => {
          const menuInfo = findCurrentClip(tracks, contextMenu.clipId);
          if (!menuInfo) return null;
          const { track: menuTrack, clip: menuClip } = menuInfo;
          const canSplit = Boolean(splitClipAtTime(menuClip, currentTimeSec, '__menu_probe__'));
          const canTrimStart = Boolean(
            trimClipWindow(menuClip, 'start', currentTimeSec - menuClip.startSec)
          );
          const canTrimEnd = Boolean(
            trimClipWindow(
              menuClip,
              'end',
              currentTimeSec - (menuClip.startSec + menuClip.durationSec)
            )
          );
          const closeAnd = (action: () => void) => {
            setContextMenu(null);
            action();
          };
          const itemClass =
            'w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-content-secondary hover:text-content hover:bg-elevated disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-content-secondary';
          return (
            <div
              ref={contextMenuRef}
              role="menu"
              aria-label="Clip context menu"
              data-testid="timeline-clip-context-menu"
              className="fixed z-50 w-52 max-h-[75vh] overflow-y-auto rounded-md bg-surface border border-line-strong shadow-elev2 p-1 text-xs space-y-0.5"
              style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            >
              <div className="px-2.5 py-1 text-2xs font-mono text-content-muted truncate">
                {menuClip.startSec.toFixed(2)}s · {menuClip.durationSec.toFixed(2)}s
                {clipHasAudioWindow(menuClip) ? ' · trimmed' : ''}
              </div>
              <button
                type="button"
                role="menuitem"
                className={itemClass}
                onClick={() =>
                  closeAnd(() => void handleAuditionSingleClip(menuTrack, menuClip))
                }
              >
                <span className="flex items-center gap-2">
                  <Play className="w-3.5 h-3.5" /> Play clip
                </span>
                <span className="text-2xs font-mono text-content-muted">cached</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={itemClass}
                onClick={() => closeAnd(() => openClipEditor(menuTrack.id, menuClip))}
              >
                <span className="flex items-center gap-2">
                  <Edit3 className="w-3.5 h-3.5" /> Edit line…
                </span>
              </button>
              <div className="border-t border-line my-1" />
              <button
                type="button"
                role="menuitem"
                disabled={!canSplit}
                className={itemClass}
                onClick={() =>
                  closeAnd(() => handleSplitAtPlayhead(menuTrack.id, menuClip.id))
                }
              >
                <span className="flex items-center gap-2">
                  <Scissors className="w-3.5 h-3.5" /> Split at playhead
                </span>
                <span className="text-2xs font-mono text-content-muted">S</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={itemClass}
                onClick={() => closeAnd(() => handleDuplicateClip(menuTrack.id, menuClip.id))}
              >
                <span className="flex items-center gap-2">
                  <CopyPlus className="w-3.5 h-3.5" /> Duplicate
                </span>
                <span className="text-2xs font-mono text-content-muted">Ctrl+D</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={itemClass}
                onClick={() => closeAnd(() => void handleCopyClip(menuTrack.id, menuClip.id))}
              >
                <span className="flex items-center gap-2">
                  <Copy className="w-3 h-3" /> Copy
                </span>
                <span className="text-2xs font-mono text-content-muted">Ctrl+C</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={itemClass}
                onClick={() => closeAnd(() => handleCutClip(menuTrack.id, menuClip.id))}
              >
                <span className="flex items-center gap-2">
                  <Scissors className="w-3 h-3" /> Cut
                </span>
                <span className="text-2xs font-mono text-content-muted">Ctrl+X</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!clipClipboard}
                className={itemClass}
                onClick={() => closeAnd(() => handlePasteClip(menuTrack.id))}
              >
                <span className="flex items-center gap-2">
                  <ClipboardPaste className="w-3.5 h-3.5" /> Paste at playhead
                </span>
                <span className="text-2xs font-mono text-content-muted">Ctrl+V</span>
              </button>
              <div className="border-t border-line my-1" />
              <button
                type="button"
                role="menuitem"
                disabled={!canTrimStart}
                className={itemClass}
                onClick={() =>
                  closeAnd(() => handleTrimToPlayhead('start', menuTrack.id, menuClip.id))
                }
              >
                <span>Trim start to playhead</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canTrimEnd}
                className={itemClass}
                onClick={() =>
                  closeAnd(() => handleTrimToPlayhead('end', menuTrack.id, menuClip.id))
                }
              >
                <span>Trim end to playhead</span>
              </button>
              <div className="border-t border-line my-1" />
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-danger hover:bg-danger/10"
                onClick={() => closeAnd(() => handleDeleteClip(menuTrack.id, menuClip.id))}
              >
                <span className="flex items-center gap-2">
                  <Trash2 className="w-3.5 h-3.5" /> Delete clip
                </span>
                <span className="text-2xs font-mono text-content-muted">Del</span>
              </button>
            </div>
          );
        })()}

      {/* Paste Multi-Speaker Script Modal */}
      {showScriptModal && (
        <div
          ref={scriptDialogRef}
          tabIndex={-1}
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-sm p-4 outline-none"
          onClick={() => setShowScriptModal(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Paste multi-character dialogue script"
        >
          <div
            className="w-full max-w-xl rounded-lg bg-surface border border-line-strong shadow-elev2 p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-content">Paste multi-character script</h2>
                <p className="text-2xs text-content-secondary mt-0.5">
                  Use <code className="font-mono text-content">Speaker: Dialogue</code> per line.
                  Missing characters are created automatically with distinct colors.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowScriptModal(false)}
                aria-label="Close script modal"
                className="vf-icon-btn w-7 h-7"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <textarea
              rows={8}
              value={scriptDraft}
              onChange={(e) => setScriptDraft(e.target.value)}
              aria-label="Dialogue script text"
              className="vf-input w-full p-3 text-xs font-mono leading-relaxed select-text resize-y"
              placeholder={'Host: Welcome everyone!\nGuest: [laugh] Happy to be here.\nNarrator: [sigh] And then...'}
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="vf-segment" role="radiogroup" aria-label="Import mode">
                <button
                  type="button"
                  onClick={() => setScriptMode('append')}
                  className={`vf-segment-item h-7 px-3 text-2xs ${
                    scriptMode === 'append' ? 'is-active' : ''
                  }`}
                >
                  Append to story
                </button>
                <button
                  type="button"
                  onClick={() => setScriptMode('replace')}
                  className={`vf-segment-item h-7 px-3 text-2xs ${
                    scriptMode === 'replace' ? 'is-active' : ''
                  }`}
                >
                  Replace story
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowScriptModal(false)}
                  className="vf-btn h-8 px-3 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleImportScript}
                  className="vf-btn vf-btn-primary h-8 px-3 text-xs"
                >
                  Import lines
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConsentModal
        open={showEdgeConsent}
        eyebrow="Cloud engine disclosure"
        title="Edge-TTS sends dialogue to Microsoft"
        icon={<Globe className="w-4 h-4" />}
        confirmLabel="I understand, render scene"
        checkboxLabel="I understand that Edge-TTS sends this scene's dialogue over the internet to the Microsoft Edge online speech relay and is not an offline or private local engine."
        onClose={() => {
          pendingEdgeActionRef.current = null;
          setShowEdgeConsent(false);
        }}
        onConfirm={handleConfirmEdgeCloud}
        testId="timeline-edge-tts-cloud-modal"
      >
        <div className="space-y-2.5">
          <p>
            At least one character uses the{' '}
            <span className="font-semibold text-content">Microsoft Edge Cloud Relay</span>, not a
            local model. VoxForge sends those lines to Microsoft&apos;s online neural speech service
            and receives synthesized audio back.
          </p>
          <ul className="rounded-md bg-well border border-line p-2.5 space-y-1.5 text-2xs">
            <li>• Dialogue text leaves this device; do not render confidential or regulated scenes.</li>
            <li>• Requires an active internet connection and is unavailable offline.</li>
            <li>• Use is subject to Microsoft&apos;s applicable service terms and availability.</li>
            <li>• Choose a local engine such as Piper or Kokoro for offline, private synthesis.</li>
          </ul>
          <p>
            Your acknowledgment is stored locally in this browser so you are not prompted on every
            render.
          </p>
        </div>
      </ConsentModal>
    </div>
  );
};
