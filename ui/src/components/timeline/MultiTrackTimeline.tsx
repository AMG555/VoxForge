import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Play,
  Pause,
  Plus,
  Trash2,
  Download,
  RotateCcw,
  Clock,
  Layers,
  FileAudio,
  Square,
  Edit3,
  Check,
  X,
} from 'lucide-react';
import { Voice } from '../../types';
import { api, isAbortError } from '../../services/api';
import {
  StudioAudioDeck,
  StudioFader,
  StudioSelect,
  StudioSelectOption,
  VuMeter,
} from '../common/StudioControls';
import { decodePeakEnvelope, formatTimecode, generateCryptoSafeId } from '../../utils/voiceHelpers';

export interface TimelineClip {
  id: string;
  startSec: number;
  durationSec: number;
  text: string;
  voiceId: string;
  audioBlob?: Blob;
  audioUrl?: string;
  isSynthesized: boolean;
}

export interface TimelineTrack {
  id: string;
  name: string;
  voiceId: string;
  color: string;
  volume: number; // 0 to 1
  pan: number; // -1 to 1
  isMuted: boolean;
  isSoloed: boolean;
  clips: TimelineClip[];
}

interface MultiTrackTimelineProps {
  voices: Voice[];
}

const DEFAULT_TRACK_COLORS = ['#F5A524', '#A1A1AA', '#8B8B93', '#B0B0B8', '#7A7A82'];
const TIMELINE_TAG_SUGGESTIONS = ['[laugh]', '[sigh]', '[gasp]', '[cough]', '[whisper]', '[/whisper]', '[pause:350ms]'];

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

  // write WAVE header
  setUint32(0x46464952); // "RIFF"
  setUint32(length - 8); // file length - 8
  setUint32(0x45564157); // "WAVE"

  setUint32(0x20746d66); // "fmt " chunk
  setUint32(16); // length = 16
  setUint16(1); // PCM (uncompressed)
  setUint16(numOfChan);
  setUint32(sampleRate);
  setUint32(sampleRate * 2 * numOfChan); // avg. bytes/sec
  setUint16(numOfChan * 2); // block-align
  setUint16(16); // 16-bit precision

  setUint32(0x61746164); // "data" - chunk
  setUint32(length - pos - 4); // chunk length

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

function pickReadyDefaultVoice(
  voices: Voice[],
  preferredId: string,
  indexFallback = 0
): string {
  const exact = voices.find((v) => v.id === preferredId);
  if (exact) return exact.id;
  const edgeVoices = voices.filter((v) => v.engine_id === 'edge-tts');
  if (edgeVoices.length > 0) {
    return edgeVoices[indexFallback % edgeVoices.length].id;
  }
  const usable = voices.filter((v) => v.engine_id !== 'mock-tts');
  return usable[indexFallback % Math.max(1, usable.length)]?.id || preferredId;
}

export const MultiTrackTimeline: React.FC<MultiTrackTimelineProps> = ({ voices }) => {
  const defaultHostVoice = pickReadyDefaultVoice(voices, 'en-US-AriaNeural', 0);
  const defaultGuestVoice = pickReadyDefaultVoice(voices, 'en-US-GuyNeural', 1);

  const [tracks, setTracks] = useState<TimelineTrack[]>([
    {
      id: 'track-1',
      name: 'Host (Julian Drake)',
      voiceId: defaultHostVoice,
      color: '#F5A524',
      volume: 0.9,
      pan: -0.15,
      isMuted: false,
      isSoloed: false,
      clips: [
        {
          id: 'clip-1',
          startSec: 0.5,
          durationSec: 4.5,
          text: 'Welcome to VoxForge Studio. Today we examine neural synthesis and high-performance audio graphs.',
          voiceId: defaultHostVoice,
          isSynthesized: false,
        },
        {
          id: 'clip-3',
          startSec: 9.5,
          durationSec: 5.0,
          text: 'Notice how the multi-engine router seamlessly distributes workloads across local and remote clusters.',
          voiceId: defaultHostVoice,
          isSynthesized: false,
        },
      ],
    },
    {
      id: 'track-2',
      name: 'Guest (Dr. Aris Vance)',
      voiceId: defaultGuestVoice,
      color: '#A1A1AA',
      volume: 0.85,
      pan: 0.2,
      isMuted: false,
      isSoloed: false,
      clips: [
        {
          id: 'clip-2',
          startSec: 5.2,
          durationSec: 4.0,
          text: 'Indeed, Julian. Zero-latency streaming completely changes the ergonomics of interactive AI agents.',
          voiceId: defaultGuestVoice,
          isSynthesized: false,
        },
      ],
    },
  ]);

  const usableVoices = voices.filter((v) => v.engine_id !== 'mock-tts');
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [zoomPxPerSec, setZoomPxPerSec] = useState<number>(45);
  const [isRenderingMaster, setIsRenderingMaster] = useState<boolean>(false);
  const renderAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      renderAbortRef.current?.abort();
    };
  }, []);

  const handleCancelRender = () => {
    if (renderAbortRef.current) {
      renderAbortRef.current.abort();
      renderAbortRef.current = null;
    }
  };
  const [masterAudioUrl, setMasterAudioUrl] = useState<string | null>(null);
  const [isMasterDirty, setIsMasterDirty] = useState<boolean>(true);
  const [isAuditioningMaster, setIsAuditioningMaster] = useState<boolean>(false);
  const [timelineStatus, setTimelineStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);
  const [newClipText, setNewClipText] = useState<string>('');
  const [tagMenuDismissed, setTagMenuDismissed] = useState<boolean>(false);
  const [activeTrackIdForAdd, setActiveTrackIdForAdd] = useState<string>(tracks[0]?.id || '');
  const [clipWaveforms, setClipWaveforms] = useState<Record<string, number[]>>({});
  const [editingClip, setEditingClip] = useState<{
    trackId: string;
    clipId: string;
    text: string;
    startSec: string;
  } | null>(null);
  const [draggedClip, setDraggedClip] = useState<{
    trackId: string;
    clipId: string;
    startX: number;
    initialStartSec: number;
  } | null>(null);

  const ensureClipWaveform = useCallback(async (clipId: string, blob?: Blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    try {
      const peaks = await decodePeakEnvelope(url, 84);
      if (peaks) {
        setClipWaveforms((prev) => ({ ...prev, [clipId]: Array.from(peaks) }));
      }
    } catch {
      // Waveform decode is progressive enhancement only
    } finally {
      URL.revokeObjectURL(url);
    }
  }, []);

  const playheadIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const masterAudioRef = useRef<HTMLAudioElement | null>(null);
  const [masterAudioEl, setMasterAudioEl] = useState<HTMLAudioElement | null>(null);
  const attachMasterAudio = useCallback((el: HTMLAudioElement | null) => {
    masterAudioRef.current = el;
    setMasterAudioEl(el);
  }, []);
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  // Object URL backing the currently auditioned clip, so it can be revoked when the
  // clip is interrupted, replaced, or the component unmounts (not only on `ended`).
  const clipAudioUrlRef = useRef<string | null>(null);

  const totalDurationSec = Math.max(
    20,
    ...tracks.flatMap((t) => t.clips.map((c) => c.startSec + c.durationSec + 2))
  );

  // Dragging clips horizontally along the timeline
  useEffect(() => {
    if (!draggedClip) return;

    const handleMouseMove = (e: MouseEvent) => {
      const deltaSec = (e.clientX - draggedClip.startX) / zoomPxPerSec;
      const newStartSec = Math.max(0, Math.round((draggedClip.initialStartSec + deltaSec) * 10) / 10);
      setTracks((prev) =>
        prev.map((t) =>
          t.id === draggedClip.trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === draggedClip.clipId ? { ...c, startSec: newStartSec } : c
                ),
              }
            : t
        )
      );
    };

    const handleMouseUp = () => {
      setDraggedClip(null);
      setIsMasterDirty(true);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [draggedClip, zoomPxPerSec]);

  // Synchronized Playhead Scrubber during Transport Play
  useEffect(() => {
    if (isPlaying) {
      playheadIntervalRef.current = setInterval(() => {
        if (masterAudioRef.current && !masterAudioRef.current.paused) {
          setCurrentTimeSec(masterAudioRef.current.currentTime);
        } else {
          setCurrentTimeSec((prev) => {
            if (prev >= totalDurationSec) {
              setIsPlaying(false);
              return 0;
            }
            return prev + 0.1;
          });
        }
      }, 80);
    } else {
      if (masterAudioRef.current && !masterAudioRef.current.paused) {
        masterAudioRef.current.pause();
        setIsAuditioningMaster(false);
      }
      if (playheadIntervalRef.current) clearInterval(playheadIntervalRef.current);
    }
    return () => {
      if (playheadIntervalRef.current) clearInterval(playheadIntervalRef.current);
    };
  }, [isPlaying, totalDurationSec]);

  // Tear down stale audio elements only when URL actually changed (do not pause newly-started audio for the same URL)
  useEffect(() => {
    if (
      masterAudioRef.current &&
      (!masterAudioUrl || masterAudioRef.current.src !== masterAudioUrl)
    ) {
      masterAudioRef.current.pause();
      masterAudioRef.current = null;
      setIsAuditioningMaster(false);
    }
    return () => {
      if (masterAudioUrl) URL.revokeObjectURL(masterAudioUrl);
    };
  }, [masterAudioUrl]);

  useEffect(() => {
    return () => {
      if (clipAudioRef.current) {
        clipAudioRef.current.pause();
        clipAudioRef.current = null;
      }
      if (clipAudioUrlRef.current) {
        URL.revokeObjectURL(clipAudioUrlRef.current);
        clipAudioUrlRef.current = null;
      }
    };
  }, []);

  const startMasterPlaybackFrom = (url: string, startSec: number) => {
    if (masterAudioRef.current) {
      masterAudioRef.current.pause();
    }
    const audio = new Audio(url);
    audio.currentTime = Math.max(0, startSec);
    audio.onended = () => {
      setIsAuditioningMaster(false);
      setIsPlaying(false);
      setCurrentTimeSec(0);
    };
    audio.onpause = () => {
      if (masterAudioRef.current === audio) {
        setIsAuditioningMaster(false);
        setIsPlaying(false);
      }
    };
    audio.ontimeupdate = () => {
      setCurrentTimeSec(audio.currentTime);
    };
    masterAudioRef.current = audio;
    setIsAuditioningMaster(true);
    setIsPlaying(true);
    audio.play().catch((e) => setTimelineStatus({ text: `Playback error: ${e.message}`, isError: true }));
  };

  const handleToggleTransportPlay = async () => {
    if (isPlaying) {
      if (masterAudioRef.current && !masterAudioRef.current.paused) {
        masterAudioRef.current.pause();
      }
      setIsPlaying(false);
      return;
    }
    if (masterAudioUrl && !isMasterDirty) {
      startMasterPlaybackFrom(masterAudioUrl, currentTimeSec);
      return;
    }
    const url = await handleRenderMaster();
    if (url) {
      startMasterPlaybackFrom(url, currentTimeSec);
    }
  };

  const handleAuditionSingleClip = async (track: TimelineTrack, clip: TimelineClip) => {
    if (clipAudioRef.current) {
      clipAudioRef.current.pause();
      clipAudioRef.current = null;
      if (clipAudioUrlRef.current) {
        URL.revokeObjectURL(clipAudioUrlRef.current);
        clipAudioUrlRef.current = null;
      }
      if (playingClipId === clip.id) {
        setPlayingClipId(null);
        return;
      }
    }
    setPlayingClipId(clip.id);
    setTimelineStatus({ text: `Synthesizing clip (${track.name})…` });
    try {
      let blob = clip.audioBlob;
      if (!blob) {
        blob = await api.synthesizeDirect({
          input: clip.text,
          voice: clip.voiceId || track.voiceId,
          speed: 1.0,
        });
        setTracks((prev) =>
          prev.map((t) =>
            t.id === track.id
              ? {
                  ...t,
                  clips: t.clips.map((c) =>
                    c.id === clip.id ? { ...c, audioBlob: blob, isSynthesized: true } : c
                  ),
                }
              : t
          )
        );
      }
      void ensureClipWaveform(clip.id, blob);
      const clipUrl = URL.createObjectURL(blob);
      clipAudioUrlRef.current = clipUrl;
      const audio = new Audio(clipUrl);
      audio.volume = Math.max(0, Math.min(1, track.volume));
      clipAudioRef.current = audio;
      audio.onended = () => {
        setPlayingClipId(null);
        if (clipAudioUrlRef.current === clipUrl) clipAudioUrlRef.current = null;
        URL.revokeObjectURL(clipUrl);
      };
      audio.play().catch(console.error);
      setTimelineStatus(null);
    } catch (err: any) {
      setPlayingClipId(null);
      setTimelineStatus({ text: err?.message || 'Clip synthesis failed', isError: true });
    }
  };

  const handleSaveClipEdit = () => {
    if (!editingClip) return;
    const trimmed = editingClip.text.trim();
    if (!trimmed) return;
    const nextStart = Math.max(0, Math.round((parseFloat(editingClip.startSec) || 0) * 10) / 10);
    setTracks((prev) =>
      prev.map((t) =>
        t.id === editingClip.trackId
          ? {
              ...t,
              clips: t.clips.map((c) =>
                c.id === editingClip.clipId
                  ? {
                      ...c,
                      text: trimmed,
                      startSec: nextStart,
                      audioBlob: c.text === trimmed ? c.audioBlob : undefined,
                      isSynthesized: c.text === trimmed ? c.isSynthesized : false,
                    }
                  : c
              ),
            }
          : t
      )
    );
    setIsMasterDirty(true);
    setEditingClip(null);
  };

  const handleAddTrack = () => {
    const newIdx = tracks.length + 1;
    const color = DEFAULT_TRACK_COLORS[tracks.length % DEFAULT_TRACK_COLORS.length];
    const pool = usableVoices.length > 0 ? usableVoices : voices;
    const newTrack: TimelineTrack = {
      id: generateCryptoSafeId('track'),
      name: `Speaker ${newIdx}`,
      voiceId: pickReadyDefaultVoice(pool, 'en-US-JennyNeural', tracks.length),
      color,
      volume: 0.85,
      pan: 0.0,
      isMuted: false,
      isSoloed: false,
      clips: [],
    };
    setTracks((prev) => [...prev, newTrack]);
    setIsMasterDirty(true);
  };

  const handleDeleteTrack = (trackId: string) => {
    setTracks((prev) => {
      const next = prev.filter((t) => t.id !== trackId);
      if (activeTrackIdForAdd === trackId) {
        setActiveTrackIdForAdd(next[0]?.id || '');
      }
      return next;
    });
    setIsMasterDirty(true);
  };

  const handleAddClip = (trackId: string) => {
    if (!newClipText.trim()) return;
    const targetTrack = tracks.find((t) => t.id === trackId) || tracks[0];
    if (!targetTrack) return;

    const estimatedDuration = Math.max(2.0, newClipText.split(/\s+/).length / 2.8);
    const latestEnd = Math.max(
      currentTimeSec,
      ...targetTrack.clips.map((c) => c.startSec + c.durationSec)
    );

    const newClip: TimelineClip = {
      id: generateCryptoSafeId('clip'),
      startSec: Math.round(latestEnd * 10) / 10,
      durationSec: Math.round(estimatedDuration * 10) / 10,
      text: newClipText.trim(),
      voiceId: targetTrack.voiceId,
      isSynthesized: false,
    };

    setTracks((prev) =>
      prev.map((t) => (t.id === targetTrack.id ? { ...t, clips: [...t.clips, newClip] } : t))
    );
    setNewClipText('');
    setIsMasterDirty(true);
  };

  const handleDeleteClip = (trackId: string, clipId: string) => {
    setTracks((prev) =>
      prev.map((t) =>
        t.id === trackId ? { ...t, clips: t.clips.filter((c) => c.id !== clipId) } : t
      )
    );
    setIsMasterDirty(true);
  };

  const handleRenderMaster = async (): Promise<string | null> => {
    renderAbortRef.current?.abort();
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
            ...c,
            trackId: t.id,
            trackVolume: t.volume,
            trackPan: t.pan,
            trackVoiceId: t.voiceId,
          }))
        )
        .sort((a, b) => a.startSec - b.startSec);

      if (allActiveClips.length === 0) {
        setTimelineStatus({ text: 'No active unmuted clips on timeline to render.', isError: true });
        return null;
      }

      const sampleRate = 24000;
      const decodeCtx = new (window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
          .webkitOfflineAudioContext)(1, sampleRate, sampleRate);

      const decodedClips: Array<{
        clip: typeof allActiveClips[0];
        buffer: AudioBuffer;
        blob: Blob;
      }> = [];

      for (let i = 0; i < allActiveClips.length; i++) {
        const clip = allActiveClips[i];
        if (controller.signal.aborted) return null;
        setTimelineStatus({
          text: `Synthesizing clip ${i + 1}/${allActiveClips.length}...`,
        });
        let blob = clip.audioBlob;
        if (!blob) {
          blob = await api.synthesizeDirect({
            input: clip.text,
            voice: clip.voiceId || clip.trackVoiceId,
            speed: 1.0,
            signal: controller.signal,
          });
        }
        if (controller.signal.aborted) return null;
        const arrayBuf = await blob.arrayBuffer();
        const audioBuffer = await decodeCtx.decodeAudioData(arrayBuf.slice(0));
        decodedClips.push({ clip, buffer: audioBuffer, blob });
      }

      const actualEndTime = Math.max(
        ...decodedClips.map((d) => d.clip.startSec + d.buffer.duration)
      );
      const mixCtx = new (window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
          .webkitOfflineAudioContext)(
        2,
        Math.max(sampleRate, Math.ceil((actualEndTime + 0.5) * sampleRate)),
        sampleRate
      );

      for (const item of decodedClips) {
        const source = mixCtx.createBufferSource();
        source.buffer = item.buffer;

        const gainNode = mixCtx.createGain();
        gainNode.gain.value = item.clip.trackVolume ?? 1.0;

        let lastNode: AudioNode = gainNode;
        if (typeof mixCtx.createStereoPanner === 'function' && item.clip.trackPan !== 0) {
          const panner = mixCtx.createStereoPanner();
          panner.pan.value = Math.max(-1, Math.min(1, item.clip.trackPan));
          gainNode.connect(panner);
          lastNode = panner;
        }

        source.connect(gainNode);
        lastNode.connect(mixCtx.destination);
        source.start(item.clip.startSec);
      }

      const renderedBuffer = await mixCtx.startRendering();
      const wavBlob = audioBufferToWav(renderedBuffer);

      const cacheMap = new Map(
        decodedClips.map((d) => [d.clip.id, { blob: d.blob, dur: d.buffer.duration }])
      );
      setTracks((prev) =>
        prev.map((t) => ({
          ...t,
          clips: t.clips.map((c) => {
            const hit = cacheMap.get(c.id);
            return hit
              ? {
                  ...c,
                  durationSec: Math.round(hit.dur * 10) / 10,
                  audioBlob: hit.blob,
                  isSynthesized: true,
                }
              : c;
          }),
        }))
      );

      for (const d of decodedClips) {
        void ensureClipWaveform(d.clip.id, d.blob);
      }

      if (masterAudioUrl) URL.revokeObjectURL(masterAudioUrl);
      const url = URL.createObjectURL(wavBlob);
      setMasterAudioUrl(url);
      setIsMasterDirty(false);
      setTimelineStatus({ text: 'Master mix ready' });
      return url;
    } catch (err: any) {
      if (isAbortError(err)) {
        setTimelineStatus({ text: 'Timeline render cancelled' });
        return null;
      }
      console.error('Master multi-track mix error:', err);
      setTimelineStatus({
        text: err?.message || 'Timeline synthesis failed — check selected track voice.',
        isError: true,
      });
      return null;
    } finally {
      if (renderAbortRef.current === controller) {
        renderAbortRef.current = null;
      }
      setIsRenderingMaster(false);
    }
  };

  const voiceOptions: StudioSelectOption<string>[] = (usableVoices.length > 0 ? usableVoices : voices).map((v) => ({
    value: v.id,
    label: v.name,
    badge: v.language,
    keywords: `${v.engine_id} ${v.language}`,
  }));

  const trackSelectOptions: StudioSelectOption<string>[] = tracks.map((t) => ({
    value: t.id,
    label: t.name,
  }));

  const formatPanLabel = (pan: number) => {
    if (Math.abs(pan) < 0.05) return 'C';
    return pan < 0 ? `L${Math.round(Math.abs(pan) * 100)}` : `R${Math.round(pan * 100)}`;
  };

  const openTagMatch = !tagMenuDismissed ? /(?:^|\s)(\[[^\]]*)$/.exec(newClipText) : null;
  const timelineTagQuery = openTagMatch ? openTagMatch[1].toLowerCase() : null;
  const timelineTagSuggestions =
    timelineTagQuery !== null
      ? TIMELINE_TAG_SUGGESTIONS.filter((tag) => tag.toLowerCase().startsWith(timelineTagQuery))
      : [];

  const applyTimelineTagSuggestion = (tag: string) => {
    setNewClipText((prev) => {
      const match = /(?:^|\s)(\[[^\]]*)$/.exec(prev);
      if (!match) return prev.trimEnd() ? `${prev.trimEnd()} ${tag} ` : `${tag} `;
      const tokenStart = match.index + (match[0].length - match[1].length);
      return `${prev.slice(0, tokenStart)}${tag} `;
    });
    setTagMenuDismissed(true);
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-app text-content select-none overflow-hidden">
      {/* Master Transport Toolbar */}
      <div className="min-h-[52px] py-2 border-b border-line bg-surface px-3 sm:px-4 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 sm:gap-4 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="p-1.5 rounded bg-elevated border border-line text-content-muted shrink-0">
              <Layers className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-semibold text-content flex items-center gap-2">
                <span className="whitespace-nowrap">Stories timeline</span>
                <span className="vf-chip font-mono">Multi-track</span>
              </h1>
              <p className="text-2xs text-content-secondary truncate hidden sm:block">
                Multi-speaker dialogue sequencer, panning &amp; stereo WAV mixdown
              </p>
            </div>
          </div>

          {/* Transport Controls */}
          <div className="flex items-center gap-2 bg-well px-2.5 py-1 rounded border border-line shrink-0">
            <button
              type="button"
              onClick={handleToggleTransportPlay}
              disabled={isRenderingMaster}
              className="p-1.5 rounded bg-brand hover:brightness-110 text-ink-1000 transition-[filter] disabled:opacity-50"
              title={isPlaying ? 'Pause' : 'Play multi-track mix'}
              aria-label={isPlaying ? 'Pause timeline mix' : 'Play timeline mix'}
            >
              {isPlaying ? <Pause className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setIsPlaying(false);
                setCurrentTimeSec(0);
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
        </div>

        {/* Right Action Bar */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="hidden sm:flex items-center gap-1 text-xs text-content-secondary vf-tnum">
            <span>Zoom</span>
            <button
              type="button"
              onClick={() => setZoomPxPerSec((z) => Math.max(25, z - 10))}
              aria-label="Zoom out timeline"
              className="w-6 h-6 flex items-center justify-center rounded bg-elevated hover:bg-line text-content border border-line transition-colors"
            >
              -
            </button>
            <span className="w-9 text-center font-mono text-2xs">{zoomPxPerSec}px</span>
            <button
              type="button"
              onClick={() => setZoomPxPerSec((z) => Math.min(90, z + 10))}
              aria-label="Zoom in timeline"
              className="w-6 h-6 flex items-center justify-center rounded bg-elevated hover:bg-line text-content border border-line transition-colors"
            >
              +
            </button>
          </div>

          <button type="button" onClick={handleAddTrack} className="vf-btn h-8 whitespace-nowrap">
            <Plus className="w-3.5 h-3.5 text-content-muted" />
            <span>Add track</span>
          </button>

          <button
            type="button"
            onClick={() => void handleRenderMaster()}
            disabled={isRenderingMaster}
            className="vf-btn h-8 whitespace-nowrap text-content font-medium"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{isRenderingMaster ? 'Bouncing master…' : 'Export master WAV'}</span>
          </button>
          {isRenderingMaster && (
            <button
              type="button"
              onClick={handleCancelRender}
              className="vf-btn vf-tint-danger h-8 px-3"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Cancel</span>
            </button>
          )}
        </div>
      </div>

      {/* Clip Addition Quick Bar */}
      <div className="px-3 sm:px-4 py-2 bg-well border-b border-line flex flex-wrap items-center gap-2">
        <span className="text-2xs font-mono text-content-secondary shrink-0">Insert Line:</span>
        <StudioSelect
          aria-label="Track to insert the dialogue line into"
          value={activeTrackIdForAdd}
          onChange={setActiveTrackIdForAdd}
          options={trackSelectOptions}
          searchable={false}
          size="sm"
          className="w-40 sm:w-44"
        />
        <div className="relative flex-1 min-w-[160px]">
          <input
            type="text"
            aria-label="Dialogue line to add"
            aria-autocomplete="list"
            aria-expanded={timelineTagSuggestions.length > 0}
            aria-controls="timeline-tag-suggestions"
            data-testid="timeline-clip-input"
            value={newClipText}
            onChange={(e) => {
              setNewClipText(e.target.value);
              setTagMenuDismissed(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && timelineTagSuggestions.length > 0) {
                e.preventDefault();
                setTagMenuDismissed(true);
                return;
              }
              if (e.key === 'Tab' && !e.shiftKey && timelineTagSuggestions.length > 0) {
                e.preventDefault();
                applyTimelineTagSuggestion(timelineTagSuggestions[0]);
                return;
              }
              if (e.key === 'Enter') handleAddClip(activeTrackIdForAdd);
            }}
            placeholder="Type dialogue line… type [ for tags like [laugh] or [pause:350ms]"
            className="vf-input w-full min-w-[160px] h-8 px-3 text-xs select-text"
          />
          {timelineTagSuggestions.length > 0 && (
            <div
              id="timeline-tag-suggestions"
              role="listbox"
              aria-label="Paralinguistic tag suggestions"
              data-testid="timeline-tag-suggestions"
              className="absolute left-0 top-full mt-1 w-56 rounded-md bg-surface border border-line-strong shadow-elev2 p-1 z-40 space-y-0.5"
            >
              <div className="px-2 py-1 text-2xs font-mono text-content-muted">
                Insert tag · Tab or click
              </div>
              {timelineTagSuggestions.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  role="option"
                  aria-selected={false}
                  data-testid={`timeline-tag-${tag.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyTimelineTagSuggestion(tag)}
                  className="w-full text-left px-2 py-1.5 rounded text-2xs font-mono text-content-secondary hover:text-content hover:bg-elevated"
                >
                  {tag}
                </button>
              ))}
            </div>
          )}
        </div>
        <datalist id="timeline-paralinguistic-tags">
          {TIMELINE_TAG_SUGGESTIONS.map((tag) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>
        <button
          type="button"
          onClick={() => handleAddClip(activeTrackIdForAdd)}
          className="vf-btn h-8 px-3 text-xs shrink-0"
        >
          <Plus className="w-3 h-3" />
          <span>Add Clip</span>
        </button>
        {timelineStatus && (
          <span
            className={`vf-chip font-mono ${
              timelineStatus.isError ? 'vf-tint-danger' : 'vf-chip-success'
            }`}
          >
            {timelineStatus.text}
          </span>
        )}
      </div>

      {/* Inline Clip Editor Bar */}
      {editingClip && (
        <div className="px-3 sm:px-4 py-2 bg-surface border-b border-brand/40 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
          <span className="inline-flex items-center gap-1.5 text-2xs font-mono text-brand shrink-0 whitespace-nowrap">
            <Edit3 className="w-3.5 h-3.5" />
            Editing clip
          </span>
          <input
            type="text"
            aria-label="Edit clip dialogue"
            list="timeline-paralinguistic-tags"
            value={editingClip.text}
            onChange={(e) => setEditingClip({ ...editingClip, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSaveClipEdit();
              if (e.key === 'Escape') setEditingClip(null);
            }}
            placeholder="Clip dialogue"
            className="vf-input flex-1 basis-56 min-w-[200px] h-8 px-2.5 text-xs select-text"
          />
          <label className="flex items-center gap-1.5 text-2xs font-mono text-content-muted whitespace-nowrap shrink-0">
            <span>Start (s)</span>
            <input
              type="number"
              aria-label="Clip start time in seconds"
              step="0.1"
              min="0"
              value={editingClip.startSec}
              onChange={(e) => setEditingClip({ ...editingClip, startSec: e.target.value })}
              className="vf-input w-20 h-8 px-2 text-2xs font-mono vf-tnum select-text"
            />
          </label>
          <div className="flex items-center gap-1.5 shrink-0 ml-auto">
            <button type="button" onClick={handleSaveClipEdit} className="vf-btn vf-btn-primary h-8 px-3 text-2xs">
              <Check className="w-3.5 h-3.5" />
              <span>Apply</span>
            </button>
            <button
              type="button"
              onClick={() => setEditingClip(null)}
              aria-label="Cancel clip edit"
              className="vf-btn h-8 px-2.5 text-2xs"
            >
              <X className="w-3.5 h-3.5" />
              <span>Cancel</span>
            </button>
          </div>
        </div>
      )}

      {/* Unified Scroll DAW Matrix: Single X/Y scroll guarantees headers and lanes stay locked */}
      <div className="flex-1 overflow-auto bg-app relative vf-scroll">
        <div
          className="min-w-full flex flex-col relative"
          style={{ width: `${Math.max(900, 268 + totalDurationSec * zoomPxPerSec)}px` }}
        >
          {/* Sticky Top Header Row */}
          <div className="sticky top-0 z-30 flex h-7 border-b border-line bg-well shrink-0">
            <div className="sticky left-0 z-40 w-52 sm:w-64 lg:w-72 shrink-0 border-r border-line bg-surface px-3 flex items-center justify-between">
              <span className="vf-label">Track console</span>
              <span className="text-2xs font-mono text-content-muted vf-tnum">{tracks.length} tracks</span>
            </div>
            <div
              className="relative flex-1 cursor-pointer bg-well"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const clickX = e.clientX - rect.left;
                setCurrentTimeSec(Math.max(0, clickX / zoomPxPerSec));
              }}
              style={{ width: `${totalDurationSec * zoomPxPerSec}px` }}
            >
              {Array.from({ length: Math.ceil(totalDurationSec / 2) }).map((_, i) => {
                const sec = i * 2;
                return (
                  <div
                    key={sec}
                    className="absolute top-0 bottom-0 border-l border-line pl-1 text-2xs font-mono text-content-muted vf-tnum flex items-center"
                    style={{ left: `${sec * zoomPxPerSec}px` }}
                  >
                    {sec}s
                  </div>
                );
              })}
            </div>
          </div>

          {/* Breakpoint-aligned Playhead Needle Overlay */}
          <div className="pointer-events-none absolute top-7 bottom-0 left-52 sm:left-64 lg:left-72 right-0 z-20 overflow-hidden">
            <div
              className="absolute top-0 bottom-0 w-0.5 bg-brand"
              style={{ left: `${currentTimeSec * zoomPxPerSec}px` }}
            />
          </div>

          {/* Track Rows (Sticky Left Console + Right Clip Lane) */}
          <div className="relative divide-y divide-line">
            {tracks.map((track) => {
              const anySoloed = tracks.some((t) => t.isSoloed);
              const isInactive = anySoloed ? !track.isSoloed || track.isMuted : track.isMuted;
              const isTrackActiveNow =
                (isPlaying && !isInactive && track.clips.some((c) => currentTimeSec >= c.startSec && currentTimeSec <= c.startSec + c.durationSec)) ||
                track.clips.some((c) => c.id === playingClipId);
              const meterDrive = isTrackActiveNow ? track.volume * 0.82 : isInactive ? 0 : track.clips.some((c) => c.isSynthesized) ? 0.14 : 0;

              return (
                <div key={track.id} className="flex min-h-[132px]">
                  {/* Sticky Track Console Strip */}
                  <div className="sticky left-0 z-20 w-52 sm:w-64 lg:w-72 shrink-0 border-r border-line bg-surface p-2.5 flex flex-col justify-between gap-2">
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: track.color }}
                        />
                        <input
                          type="text"
                          aria-label="Track name"
                          value={track.name}
                          onChange={(e) =>
                            setTracks((prev) =>
                              prev.map((t) => (t.id === track.id ? { ...t, name: e.target.value } : t))
                            )
                          }
                          className="bg-transparent text-xs font-semibold text-content focus:outline-none w-full min-w-0"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => handleDeleteTrack(track.id)}
                        className="text-content-muted hover:text-danger transition-colors p-1 shrink-0"
                        title="Delete Track"
                        aria-label={`Delete ${track.name}`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>

                    <StudioSelect
                      aria-label={`Voice for ${track.name}`}
                      size="sm"
                      searchable
                      searchPlaceholder="Filter voices…"
                      value={track.voiceId}
                      options={voiceOptions}
                      onChange={(nextVoice) => {
                        setTracks((prev) =>
                          prev.map((t) =>
                            t.id === track.id
                              ? {
                                  ...t,
                                  voiceId: nextVoice,
                                  clips: t.clips.map((c) => ({
                                    ...c,
                                    voiceId: nextVoice,
                                    audioBlob: undefined,
                                    isSynthesized: false,
                                  })),
                                }
                              : t
                          )
                        );
                        setIsMasterDirty(true);
                      }}
                    />

                    <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-2">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            setTracks((prev) =>
                              prev.map((t) =>
                                t.id === track.id ? { ...t, isMuted: !t.isMuted } : t
                              )
                            )
                          }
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
                          onClick={() =>
                            setTracks((prev) =>
                              prev.map((t) =>
                                t.id === track.id ? { ...t, isSoloed: !t.isSoloed } : t
                              )
                            )
                          }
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
                        onChange={(vol) => {
                          setTracks((prev) =>
                            prev.map((t) => (t.id === track.id ? { ...t, volume: vol } : t))
                          );
                          setIsMasterDirty(true);
                        }}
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
                        onChange={(pan) => {
                          setTracks((prev) =>
                            prev.map((t) => (t.id === track.id ? { ...t, pan } : t))
                          );
                          setIsMasterDirty(true);
                        }}
                      />
                    </div>

                    <VuMeter level={meterDrive} segments={14} />
                  </div>

                  {/* Clip Lane */}
                  <div
                    className={`relative flex-1 bg-app hover:bg-well/40 transition-opacity ${
                      isInactive ? 'opacity-40' : ''
                    }`}
                    style={{ width: `${totalDurationSec * zoomPxPerSec}px` }}
                  >
                    {track.clips.map((clip) => {
                      const clipLeft = clip.startSec * zoomPxPerSec;
                      const clipWidth = Math.max(64, clip.durationSec * zoomPxPerSec);
                      const peaks = clipWaveforms[clip.id];

                      return (
                        <div
                          key={clip.id}
                          onMouseDown={(e) => {
                            e.stopPropagation();
                            setDraggedClip({
                              trackId: track.id,
                              clipId: clip.id,
                              startX: e.clientX,
                              initialStartSec: clip.startSec,
                            });
                          }}
                          className={`absolute top-2 bottom-2 rounded-md border bg-surface px-2 py-1.5 flex flex-col justify-between overflow-hidden transition-colors cursor-grab active:cursor-grabbing ${
                            draggedClip?.clipId === clip.id
                              ? 'ring-1 ring-brand border-brand z-20'
                              : playingClipId === clip.id
                              ? 'border-brand-strong'
                              : 'border-line hover:border-line-strong'
                          }`}
                          style={{
                            left: `${clipLeft}px`,
                            width: `${clipWidth}px`,
                            borderLeftWidth: '3px',
                            borderLeftColor: track.color || 'var(--vf-amber)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-1 text-2xs font-mono">
                            <span className="font-semibold truncate text-content vf-tnum">
                              {clip.startSec.toFixed(1)}s · {clip.durationSec.toFixed(1)}s
                            </span>
                            <div className="flex items-center gap-0.5 shrink-0">
                              <button
                                type="button"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleAuditionSingleClip(track, clip);
                                }}
                                aria-label={`Play clip ${clip.id}`}
                                className={`p-0.5 rounded transition-colors ${
                                  playingClipId === clip.id
                                    ? 'text-success'
                                    : 'text-content-muted hover:text-content'
                                }`}
                                title="Play Clip"
                              >
                                {playingClipId === clip.id ? (
                                  <Pause className="w-3 h-3 fill-current" />
                                ) : (
                                  <Play className="w-3 h-3 fill-current" />
                                )}
                              </button>
                              <button
                                type="button"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingClip({
                                    trackId: track.id,
                                    clipId: clip.id,
                                    text: clip.text,
                                    startSec: String(clip.startSec),
                                  });
                                }}
                                aria-label={`Edit clip ${clip.id}`}
                                className="p-0.5 rounded text-content-muted hover:text-content transition-colors"
                                title="Edit Line"
                              >
                                <Edit3 className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDeleteClip(track.id, clip.id);
                                }}
                                aria-label={`Delete clip ${clip.id}`}
                                className="p-0.5 rounded text-content-muted hover:text-danger transition-colors"
                                title="Remove Line"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </div>

                          {peaks ? (
                            <svg
                              viewBox={`0 0 ${peaks.length * 2} 28`}
                              preserveAspectRatio="none"
                              className="w-full h-7 my-0.5 block"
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
                                    stroke={track.color || 'var(--vf-amber)'}
                                    strokeOpacity="0.82"
                                    strokeWidth="1.2"
                                    strokeLinecap="round"
                                  />
                                );
                              })}
                            </svg>
                          ) : (
                            <p className="text-2xs text-content-secondary line-clamp-2 leading-tight">
                              {clip.text}
                            </p>
                          )}

                          <div className="flex items-center justify-between text-2xs font-mono text-content-muted gap-1">
                            <span className="truncate">
                              {peaks ? clip.text : voices.find((v) => v.id === clip.voiceId)?.name || 'Voice'}
                            </span>
                            <FileAudio className="w-3 h-3 shrink-0 text-content-muted" />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Master Mix Deck Bar */}
      {masterAudioUrl && (
        <div className="shrink-0 border-t border-line bg-surface px-3 sm:px-4 py-2">
          <audio
            ref={attachMasterAudio}
            src={masterAudioUrl}
            onPlay={() => setIsAuditioningMaster(true)}
            onPause={() => setIsAuditioningMaster(false)}
            onEnded={() => setIsAuditioningMaster(false)}
            className="hidden"
            preload="metadata"
          />
          <StudioAudioDeck
            audioElement={masterAudioEl}
            src={masterAudioUrl}
            isPlaying={isAuditioningMaster}
            label="Master Mix"
            meta={isMasterDirty ? 'Changes pending re-bounce' : 'Rendered 24kHz Stereo WAV'}
            downloadName="voxforge_stories_master_mix.wav"
            compact
          />
        </div>
      )}
    </div>
  );
};
