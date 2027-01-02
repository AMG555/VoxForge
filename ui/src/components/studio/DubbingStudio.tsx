import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileAudio,
  FileText,
  Film,
  Globe,
  Layers,
  Loader2,
  Play,
  Sparkles,
  Square,
  Captions,
  Users,
} from 'lucide-react';
import type { DubResponse, Voice } from '../../types';
import { api, isAbortError } from '../../services/api';
import {
  loadRenderedAudio,
  renderedAudioFingerprint,
  saveRenderedAudio,
} from '../../services/renderedAudioCache';
import { getEngineBackendDisplayName, getEngineDisplayName } from '../../services/engineMetadata';
import { useAppDispatch, useAppSelector } from '../../store';
import { setUiMode } from '../../store/uiSlice';
import { ScreenHeader } from '../common/ScreenHeader';
import { ConsentModal } from '../common/ConsentModal';
import { GenerationProgress } from '../common/GenerationProgress';
import { StudioSelect, StudioSwitch } from '../common/StudioControls';
import {
  CueSuggestionBanner,
  DeliveryStyleSelect,
  insertCueIntoTextarea,
} from '../common/ExpressionToolbar';
import { TimelineCueChipRow } from '../timeline/TimelineCueControls';
import {
  cleanInstructValue,
  suggestExpressionCues,
  type CueSuggestionResult,
} from '../../utils/expressionPresets';
import { sortVoicesFavoritesFirst } from '../../utils/voiceFavorites';
import {
  acknowledgeEdgeCloud,
  base64ToBlob,
  downloadBlob,
  dubCuesFromResult,
  dubProgressPercent,
  generateSrt,
  hasEdgeCloudAcknowledgment,
  parseDubbingScript,
  type DubProgressStage,
  type SrtCueInput,
} from '../../utils/studioHelpers';

interface DubbingStudioProps {
  voices: Voice[];
  onNavigate?: (tab: 'timeline' | 'audiobooks') => void;
}

const DRAFT_KEY = 'voxforge_dubbing_draft_v1';

const SAMPLE_SCRIPT = `Maya: Good evening. The harbor fog is rolling in early tonight.
Elias: Then we should finish loading the boat before the tide turns.
Maya: [laugh] You always say that, and yet we never miss the ferry.
Elias: One day the story will be about us, not the ferryman.`;

interface DubbingDraft {
  rawScript: string;
  voiceMap: Record<string, string>;
  gapMs: number;
  mastering: boolean;
  speed: number;
  pitch: number;
  allowToneMatch: boolean;
  instruct?: string;
}

function loadDraft(): Partial<DubbingDraft> {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function defaultVoiceForIndex(voices: Voice[], index: number): string {
  const preferred = ['en-US-AriaNeural', 'en-US-GuyNeural'];
  for (let i = 0; i < preferred.length; i++) {
    const candidate = voices.find((v) => v.id === preferred[(index + i) % preferred.length]);
    if (candidate) return candidate.id;
  }
  return voices[index % Math.max(1, voices.length)]?.id || preferred[index % preferred.length];
}

interface DubResultState {
  url: string;
  blob: Blob;
  filename: string;
  response: DubResponse;
  cues: SrtCueInput[];
  roleSpeakers: string[];
  texts: string[];
}

interface DubbingProgressState {
  stage: DubProgressStage;
  completedLines: number;
  lineCount: number;
  lineIndex?: number;
  speaker?: string;
  durationSeconds?: number;
  percent: number;
}

function dubStageLabel(stage: DubProgressStage): string {
  switch (stage) {
    case 'starting':
      return 'Preparing script and voices';
    case 'line_start':
      return 'Synthesizing voices line by line';
    case 'line_done':
      return 'Synthesizing voices line by line';
    case 'mixing':
      return 'Mixing dialogue and applying limiter';
    case 'mastering':
      return 'Applying broadcast mastering';
    case 'encoding':
      return 'Encoding mixed audio';
    default:
      return 'Rendering dub';
  }
}

function dubStageDetail(progress: DubbingProgressState): string {
  switch (progress.stage) {
    case 'starting':
      return `Starting ${progress.lineCount} line${progress.lineCount === 1 ? '' : 's'}…`;
    case 'line_start': {
      const lineNumber = (progress.lineIndex ?? progress.completedLines) + 1;
      return `Synthesizing line ${lineNumber} of ${progress.lineCount}${
        progress.speaker ? ` · ${progress.speaker}` : ''
      }`;
    }
    case 'line_done': {
      const lineNumber = (progress.lineIndex ?? progress.completedLines - 1) + 1;
      const duration =
        progress.durationSeconds !== undefined
          ? ` (${progress.durationSeconds.toFixed(1)}s audio)`
          : '';
      return `Finished line ${lineNumber} of ${progress.lineCount}${duration}${
        progress.speaker ? ` · ${progress.speaker}` : ''
      }`;
    }
    case 'mixing':
      return `Mixing ${progress.lineCount} synthesized line${progress.lineCount === 1 ? '' : 's'}…`;
    case 'mastering':
      return 'Running broadcast EQ, compressor, and de-esser…';
    case 'encoding':
      return 'Encoding the mixed WAV file…';
    default:
      return dubStageLabel(progress.stage);
  }
}

export const DubbingStudio: React.FC<DubbingStudioProps> = ({ voices, onNavigate }) => {
  const dispatch = useAppDispatch();
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const isSimpleMode = uiMode === 'simple';
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const initialDraft = useMemo(loadDraft, []);
  const [rawScript, setRawScript] = useState<string>(
    typeof initialDraft.rawScript === 'string' ? initialDraft.rawScript : SAMPLE_SCRIPT
  );
  const [voiceMap, setVoiceMap] = useState<Record<string, string>>(
    initialDraft.voiceMap && typeof initialDraft.voiceMap === 'object' ? initialDraft.voiceMap : {}
  );
  const [gapMs, setGapMs] = useState<number>(
    typeof initialDraft.gapMs === 'number' ? initialDraft.gapMs : 180
  );
  const [mastering, setMastering] = useState<boolean>(initialDraft.mastering === true);
  const [speed, setSpeed] = useState<number>(
    typeof initialDraft.speed === 'number' ? initialDraft.speed : 1
  );
  const [pitch, setPitch] = useState<number>(
    typeof initialDraft.pitch === 'number' ? initialDraft.pitch : 0
  );
  const [allowToneMatch, setAllowToneMatch] = useState<boolean>(
    initialDraft.allowToneMatch === true
  );
  const [instruct, setInstruct] = useState<string>(
    typeof initialDraft.instruct === 'string' ? initialDraft.instruct : ''
  );
  const [cueSuggestion, setCueSuggestion] = useState<CueSuggestionResult | null>(null);
  const [isRendering, setIsRendering] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [notice, setNotice] = useState<string>('');
  const [progress, setProgress] = useState<DubbingProgressState | null>(null);
  const [result, setResult] = useState<DubResultState | null>(null);
  const [showEdgeConsent, setShowEdgeConsent] = useState<boolean>(false);
  const [elapsedSecs, setElapsedSecs] = useState<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const scriptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resultUrlRef = useRef<string | null>(null);
  const resultRef = useRef<DubResultState | null>(null);

  useEffect(() => {
    resultRef.current = result;
  }, [result]);

  const parsedLines = useMemo(() => parseDubbingScript(rawScript), [rawScript]);
  const speakers = useMemo(() => {
    const seen: string[] = [];
    for (const line of parsedLines) {
      if (!seen.includes(line.speaker)) seen.push(line.speaker);
    }
    return seen;
  }, [parsedLines]);
  const totalChars = useMemo(
    () => parsedLines.reduce((sum, line) => sum + line.text.length, 0),
    [parsedLines]
  );
  const tooManyLines = parsedLines.length > 500;
  const lineTooLong = parsedLines.some((line) => line.text.length > 10_000);

  // Ensure every detected speaker has a selectable voice assignment.
  useEffect(() => {
    if (speakers.length === 0) return;
    setVoiceMap((prev) => {
      let changed = false;
      const next = { ...prev };
      speakers.forEach((speaker, idx) => {
        if (!next[speaker]) {
          next[speaker] = defaultVoiceForIndex(voices, idx);
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [speakers, voices]);

  useEffect(() => {
    const draft: DubbingDraft = {
      rawScript,
      voiceMap,
      gapMs,
      mastering,
      speed,
      pitch,
      allowToneMatch,
      ...(cleanInstructValue(instruct) ? { instruct: cleanInstructValue(instruct) } : {}),
    };
    try {
      window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      // Draft persistence is best-effort; never block synthesis on storage quota.
    }
  }, [rawScript, voiceMap, gapMs, mastering, speed, pitch, allowToneMatch, instruct]);

  useEffect(() => {
    if (!isRendering) return;
    setElapsedSecs(0);
    const timer = window.setInterval(() => setElapsedSecs((sec) => sec + 1), 1000);
    return () => window.clearInterval(timer);
  }, [isRendering]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
    },
    []
  );

  const voiceOptions = useMemo(
    () =>
      sortVoicesFavoritesFirst(voices, favoriteVoiceIds).map((voice) => ({
        value: voice.id,
        label: voice.name,
        sublabel: `${getEngineDisplayName(voice.engine_id)} · ${voice.language}`,
        badge: voice.engine_id === 'edge-tts' ? 'CLOUD' : undefined,
        favorite: favoriteVoiceIds.includes(voice.id),
      })),
    [voices, favoriteVoiceIds]
  );

  const resolvedVoiceId = useCallback(
    (speaker: string, fallbackIndex = 0) =>
      voiceMap[speaker] || defaultVoiceForIndex(voices, fallbackIndex),
    [voiceMap, voices]
  );

  const findVoice = useCallback(
    (voiceId: string) => voices.find((voice) => voice.id === voiceId),
    [voices]
  );

  const renderTargetsEdgeCloud = useCallback((): boolean => {
    return parsedLines.some((line, idx) => {
      const id = resolvedVoiceId(line.speaker, idx);
      const voice = findVoice(id);
      return voice?.engine_id === 'edge-tts' || (!voice && /-Neural$/i.test(id));
    });
  }, [parsedLines, resolvedVoiceId, findVoice]);

  const buildDubRequest = useCallback(() => {
    const speakerIndex = new Map<string, number>();
    speakers.forEach((speaker, idx) => speakerIndex.set(speaker, idx));
    const activeInstruct = cleanInstructValue(instruct);
    return {
      script: parsedLines.map((line, idx) => ({
        speaker: resolvedVoiceId(line.speaker, speakerIndex.get(line.speaker) ?? idx),
        text: line.text,
        ...(line.startSeconds !== undefined ? { start_seconds: line.startSeconds } : {}),
        ...(activeInstruct ? { instruct: activeInstruct } : {}),
        speed,
        pitch,
      })),
      gap_ms: Math.max(0, Math.min(60_000, Math.round(Number(gapMs) || 0))),
      response_format: 'wav' as const,
      mastering,
      allow_tone_match: allowToneMatch,
    };
  }, [parsedLines, speakers, resolvedVoiceId, gapMs, mastering, speed, pitch, allowToneMatch, instruct]);

  const restoreCachedDub = useCallback(
    async (key: string): Promise<DubResultState | null> => {
      const cached = await loadRenderedAudio(key);
      if (!cached) return null;
      const meta = (cached.meta || {}) as {
        response?: DubResponse;
        roleSpeakers?: string[];
        texts?: string[];
      };
      if (!meta.response || !Array.isArray(meta.response.lines)) return null;
      const response: DubResponse = { ...meta.response, audio_base64: '' };
      const roleSpeakers = Array.isArray(meta.roleSpeakers)
        ? meta.roleSpeakers
        : parsedLines.map((line) => line.speaker);
      const texts = Array.isArray(meta.texts)
        ? meta.texts
        : parsedLines.map((line) => line.text);
      const url = URL.createObjectURL(cached.blob);
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = url;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      return {
        url,
        blob: cached.blob,
        filename: `voxforge-dub-${stamp}.wav`,
        response,
        cues: dubCuesFromResult(response.lines, texts, roleSpeakers),
        roleSpeakers,
        texts,
      };
    },
    [parsedLines]
  );

  // Restore the saved dub output when the restored draft matches a cached render.
  useEffect(() => {
    if (resultRef.current || isRendering) return;
    if (parsedLines.length === 0 || tooManyLines || lineTooLong) return;
    let cancelled = false;
    const restore = async () => {
      const request = buildDubRequest();
      const key = `dub:${await renderedAudioFingerprint({ kind: 'dub', ...request })}`;
      const restored = await restoreCachedDub(key);
      if (cancelled || !restored || resultRef.current) {
        if (restored && (cancelled || resultRef.current)) URL.revokeObjectURL(restored.url);
        return;
      }
      resultRef.current = restored;
      setResult(restored);
      setNotice('Restored saved dub render — no lines were re-synthesized.');
    };
    void restore().catch((err: unknown) => {
      console.warn('Could not restore cached dub render:', err);
    });
    return () => {
      cancelled = true;
    };
  }, [
    buildDubRequest,
    restoreCachedDub,
    parsedLines.length,
    tooManyLines,
    lineTooLong,
    isRendering,
  ]);

  const executeRender = async () => {
    if (isRendering) return;
    if (parsedLines.length === 0) {
      setError('Write at least one script line before rendering.');
      return;
    }
    if (tooManyLines) {
      setError('A dubbing script can contain at most 500 lines. Split it into smaller reels.');
      return;
    }
    if (lineTooLong) {
      setError('One script line exceeds the 10,000 character limit.');
      return;
    }
    const missingVoice = parsedLines.find((line, idx) => !resolvedVoiceId(line.speaker, idx));
    if (missingVoice) {
      setError('Choose a voice for every speaker before rendering.');
      return;
    }

    setError('');
    setNotice('');
    setProgress({
      stage: 'starting',
      completedLines: 0,
      lineCount: parsedLines.length,
      percent: dubProgressPercent('starting', 0, parsedLines.length),
    });
    setIsRendering(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const request = buildDubRequest();
      const cacheKey = `dub:${await renderedAudioFingerprint({ kind: 'dub', ...request })}`;

      const cachedResult = await restoreCachedDub(cacheKey);
      if (controller.signal.aborted) {
        if (cachedResult) URL.revokeObjectURL(cachedResult.url);
        return;
      }
      if (cachedResult) {
        resultRef.current = cachedResult;
        setResult(cachedResult);
        setNotice('Loaded saved dub render — no lines were re-synthesized.');
        return;
      }

      const response = await api.dubScriptStream(
        request,
        {
          signal: controller.signal,
          onProgress: (event) => {
            if (controller.signal.aborted) return;
            setProgress({
              stage: event.stage,
              completedLines: event.completed_lines,
              lineCount: event.line_count,
              lineIndex: event.line_index,
              speaker: event.speaker,
              durationSeconds: event.duration_seconds,
              percent: dubProgressPercent(event.stage, event.completed_lines, event.line_count),
            });
          },
        }
      );
      if (controller.signal.aborted) return;

      const blob = base64ToBlob(response.audio_base64, response.content_type || 'audio/wav');
      const roleSpeakers = parsedLines.map((line) => line.speaker);
      const texts = parsedLines.map((line) => line.text);
      const cues = dubCuesFromResult(response.lines, texts, roleSpeakers);
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
      const url = URL.createObjectURL(blob);
      resultUrlRef.current = url;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const nextResult: DubResultState = {
        url,
        blob,
        filename: `voxforge-dub-${stamp}.wav`,
        response,
        cues,
        roleSpeakers,
        texts,
      };
      resultRef.current = nextResult;
      setResult(nextResult);
      await saveRenderedAudio(cacheKey, blob, {
        response: { ...response, audio_base64: '' },
        roleSpeakers,
        texts,
      });
    } catch (err: unknown) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Dubbing failed. Check the server and try again.');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setProgress(null);
      setIsRendering(false);
    }
  };

  const handleRender = () => {
    if (isRendering) return;
    if (parsedLines.length === 0) {
      setError('Write at least one script line before rendering.');
      return;
    }
    if (tooManyLines) {
      setError('A dubbing script can contain at most 500 lines. Split it into smaller reels.');
      return;
    }
    if (lineTooLong) {
      setError('One script line exceeds the 10,000 character limit.');
      return;
    }
    if (renderTargetsEdgeCloud() && !hasEdgeCloudAcknowledgment()) {
      setShowEdgeConsent(true);
      return;
    }
    void executeRender();
  };

  const handleConfirmEdgeCloud = () => {
    acknowledgeEdgeCloud();
    setShowEdgeConsent(false);
    void executeRender();
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setProgress(null);
    setIsRendering(false);
    setNotice('Dub render cancelled. No output was replaced.');
  };

  const handleDownloadSrt = () => {
    if (!result) return;
    const srt = generateSrt(result.cues);
    const srtName = result.filename.replace(/\.wav$/i, '.srt');
    downloadBlob(new Blob([srt], { type: 'application/x-subrip;charset=utf-8' }), srtName);
  };

  const renderTargetCount = speakers.filter((speaker) => {
    const id = resolvedVoiceId(speaker, speakers.indexOf(speaker));
    const voice = findVoice(id);
    return voice?.engine_id === 'edge-tts' || (!voice && /-Neural$/i.test(id));
  }).length;

  return (
    <div className="flex-1 flex flex-col h-full min-w-0 bg-app text-content overflow-hidden">
      <ScreenHeader
        overline="Dialogue"
        title="Dubbing"
        icon={<Film className="w-4 h-4 text-brand" />}
        description={
          isSimpleMode
            ? 'Turn a multi-speaker script into a mixed WAV and matching SRT captions.'
            : 'Turn a multi-speaker script into a timed, mixed WAV with per-line timing and a matching SRT caption track.'
        }
        actions={
          <>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('timeline')}
                className="vf-btn h-8 text-xs"
                title="Open the multi-track Story Timeline editor"
              >
                <Layers className="w-3.5 h-3.5 text-content-muted" />
                <span className="hidden sm:inline">Open Story Timeline</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleRender}
              disabled={isRendering || parsedLines.length === 0 || tooManyLines || lineTooLong}
              className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
              data-testid="dubbing-render-button"
            >
              {isRendering ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Rendering {progress?.percent ?? 0}%</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Render dub</span>
                </>
              )}
            </button>
          </>
        }
      />

      <div className="flex-1 min-h-0 overflow-y-auto vf-scroll">
        <div className="max-w-[1320px] mx-auto p-4 sm:p-5 lg:p-6 space-y-4">
          <div className="rounded-lg border border-line bg-well px-3.5 py-2.5 text-2xs text-content-secondary flex items-start gap-2.5">
            <AlertTriangle className="w-3.5 h-3.5 text-caution shrink-0 mt-0.5" />
            <p>
              {isSimpleMode ? (
                <>
                  <span className="text-content font-medium">Audio-only mode.</span>{' '}
                  Export dialogue audio and captions here, or use Story Timeline to sync with video.
                </>
              ) : (
                <>
                  <span className="text-content font-medium">Audio-only dubbing.</span>{' '}
                  VoxForge renders the mixed dialogue WAV and SRT timing track. Video upload and video
                  muxing are not available in this build — bring the WAV + SRT into your video editor
                  or use the Story Timeline for scene-level arrangement.
                </>
              )}
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] gap-4 items-start">
            <div className="space-y-4 min-w-0">
              <section className="rounded-lg border border-line bg-surface overflow-hidden">
                <div className="vf-panel-header">
                  <span className="flex items-center gap-2">
                    <FileText className="w-3.5 h-3.5 text-content-muted" />
                    Script
                  </span>
                  <span className="text-2xs font-mono font-normal text-content-muted vf-tnum">
                    {parsedLines.length} line{parsedLines.length === 1 ? '' : 's'} · {speakers.length}{' '}
                    speaker{speakers.length === 1 ? '' : 's'} · {totalChars.toLocaleString()} chars
                  </span>
                </div>
                <div className="p-3.5 space-y-2.5">
                  <textarea
                    ref={scriptTextareaRef}
                    value={rawScript}
                    onChange={(e) => {
                      setRawScript(e.target.value);
                      setError('');
                      if (cueSuggestion) setCueSuggestion(null);
                    }}
                    rows={12}
                    aria-label="Dubbing script"
                    data-testid="dubbing-script-input"
                    placeholder={'Maya: Good evening.\nElias: The fog is rolling in early tonight.'}
                    className="vf-input w-full p-3 text-xs font-mono resize-y leading-relaxed select-text"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <TimelineCueChipRow
                      onInsert={(tag) =>
                        insertCueIntoTextarea(
                          scriptTextareaRef.current,
                          rawScript,
                          tag,
                          (next) => {
                            setRawScript(next);
                            setError('');
                          }
                        )
                      }
                      label="Cues"
                      ariaLabel="Insert emotion or delivery cue at cursor in dubbing script"
                      testIdPrefix="dubbing-chip"
                    />
                    <button
                      type="button"
                      disabled={!rawScript.trim()}
                      onClick={() => setCueSuggestion(suggestExpressionCues(rawScript))}
                      data-testid="dubbing-suggest-cues-button"
                      className="vf-btn h-7 px-2.5 text-2xs shrink-0 disabled:opacity-40"
                    >
                      <Sparkles className="w-3 h-3 text-brand" />
                      <span>Suggest cues</span>
                    </button>
                  </div>
                  {cueSuggestion && (
                    <CueSuggestionBanner
                      suggestion={cueSuggestion}
                      testId="dubbing-cue-suggestion"
                      onApply={() => {
                        if (cueSuggestion.changes.length > 0) {
                          setRawScript(cueSuggestion.suggestedText);
                        }
                        if (cueSuggestion.suggestedPreset && !instruct) {
                          setInstruct(cueSuggestion.suggestedPreset);
                        }
                        setCueSuggestion(null);
                      }}
                      onDismiss={() => setCueSuggestion(null)}
                    />
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-2xs font-mono text-content-muted">
                    <span>
                      One line per cue: <span className="text-content-secondary">Speaker: text</span>. Optional
                      cue start: <span className="text-content-secondary">Speaker [00:05]: text</span>.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setRawScript(SAMPLE_SCRIPT);
                        setError('');
                      }}
                      className="text-content-secondary hover:text-content hover:underline"
                    >
                      Load sample script
                    </button>
                  </div>
                  {(tooManyLines || lineTooLong) && (
                    <div className="text-2xs font-mono text-danger">
                      {tooManyLines && 'Max 500 lines per render. '}
                      {lineTooLong && 'A single line exceeds 10,000 characters.'}
                    </div>
                  )}
                </div>
              </section>

              <section className="rounded-lg border border-line bg-surface overflow-hidden">
                <div className="vf-panel-header">
                  <span className="flex items-center gap-2">
                    <Users className="w-3.5 h-3.5 text-content-muted" />
                    Cast &amp; voices
                  </span>
                  <span className="vf-chip text-2xs font-mono font-normal">
                    {speakers.length} role{speakers.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="p-3.5 space-y-2">
                  {speakers.length === 0 ? (
                    <p className="text-xs text-content-muted">
                      Speaker roles appear here once the script has at least one dialogue line.
                    </p>
                  ) : (
                    speakers.map((speaker, idx) => (
                      <div
                        key={speaker}
                        className="grid grid-cols-1 sm:grid-cols-[minmax(110px,0.6fr)_minmax(0,1.4fr)] items-center gap-2"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="w-5 h-5 rounded bg-elevated border border-line text-2xs font-mono text-content-muted flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <span className="text-xs font-medium text-content truncate" title={speaker}>
                            {speaker}
                          </span>
                        </div>
                        <StudioSelect
                          value={resolvedVoiceId(speaker, idx)}
                          onChange={(next) => {
                            setVoiceMap((prev) => ({ ...prev, [speaker]: next }));
                            setError('');
                          }}
                          options={voiceOptions}
                          placeholder="Choose voice…"
                          aria-label={`Voice for ${speaker}`}
                          size="sm"
                        />
                      </div>
                    ))
                  )}
                </div>
              </section>
            </div>

            <div className="space-y-4 min-w-0">
              <section className="rounded-lg border border-line bg-surface overflow-hidden">
                <div className="vf-panel-header">
                  <span className="flex items-center gap-2">
                    <FileAudio className="w-3.5 h-3.5 text-content-muted" />
                    Mix settings
                  </span>
                  {renderTargetCount > 0 && (
                    <span className="vf-chip vf-chip-amber text-2xs font-mono font-normal">
                      <Globe className="w-3 h-3 text-brand" />
                      {renderTargetCount} cloud role{renderTargetCount === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                <div className="p-3.5 space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="dub-gap" className="vf-label block mb-1">
                        Line gap (ms)
                      </label>
                      <input
                        id="dub-gap"
                        type="number"
                        min={0}
                        max={60000}
                        step={20}
                        value={gapMs}
                        onChange={(e) => setGapMs(Number(e.target.value) || 0)}
                        className="vf-input h-8 text-xs font-mono vf-tnum"
                      />
                    </div>
                    <div>
                      <label htmlFor="dub-speed" className="vf-label block mb-1">
                        Speed ({speed.toFixed(2)}×)
                      </label>
                      <input
                        id="dub-speed"
                        type="range"
                        min={0.5}
                        max={2}
                        step={0.05}
                        value={speed}
                        onChange={(e) => setSpeed(Number(e.target.value))}
                        className="w-full h-8 accent-[var(--vf-amber)]"
                      />
                    </div>
                    <div className="col-span-2">
                      <label htmlFor="dub-delivery" className="vf-label block mb-1">
                        Delivery style
                      </label>
                      <DeliveryStyleSelect
                        id="dub-delivery"
                        value={instruct}
                        onChange={setInstruct}
                        ariaLabel="Dubbing delivery style"
                        testId="dubbing-delivery-select"
                      />
                    </div>
                    {!isSimpleMode && (
                      <>
                        <div>
                          <label htmlFor="dub-pitch" className="vf-label block mb-1">
                            Pitch ({pitch > 0 ? '+' : ''}
                            {pitch.toFixed(1)} st)
                          </label>
                          <input
                            id="dub-pitch"
                            type="range"
                            min={-12}
                            max={12}
                            step={0.5}
                            value={pitch}
                            onChange={(e) => setPitch(Number(e.target.value))}
                            className="w-full h-8 accent-[var(--vf-amber)]"
                          />
                        </div>
                        <div className="flex items-end">
                          <div className="w-full flex items-center justify-between h-8 px-2.5 rounded-md border border-line bg-well">
                            <span className="text-2xs text-content-secondary">Mastering</span>
                            <StudioSwitch
                              checked={mastering}
                              onChange={setMastering}
                              aria-label="Apply broadcast mastering to the dub mix"
                              size="sm"
                            />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                  {!isSimpleMode ? (
                    <label className="flex items-start gap-2 text-2xs text-content-secondary cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={allowToneMatch}
                        onChange={(e) => setAllowToneMatch(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        style={{ accentColor: 'var(--vf-amber)' }}
                      />
                      <span>
                        Allow non-neural Tone Match for cloned profiles when the neural sidecar is
                        unavailable (off = fail closed).
                      </span>
                    </label>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-content-muted">
                      <span>
                        Pitch, broadcast mastering, and cloned-voice fallback live in Pro mode.
                      </span>
                      <button
                        type="button"
                        onClick={() => dispatch(setUiMode('studio'))}
                        className="text-content-secondary hover:text-content underline underline-offset-2"
                      >
                        Switch to Pro mode
                      </button>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleRender}
                      disabled={
                        isRendering || parsedLines.length === 0 || tooManyLines || lineTooLong
                      }
                      className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
                    >
                      {isRendering ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Rendering {progress?.percent ?? 0}%</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>Render dub</span>
                        </>
                      )}
                    </button>
                    {isRendering && (
                      <button
                        type="button"
                        onClick={handleCancel}
                        className="vf-btn vf-tint-danger h-8 px-3 text-xs"
                      >
                        <Square className="w-3 h-3 fill-current" />
                        <span>Cancel</span>
                      </button>
                    )}
                  </div>
                </div>
              </section>

              {isRendering && progress && (
                <GenerationProgress
                  title="Rendering dub"
                  stageLabel={dubStageLabel(progress.stage)}
                  detail={dubStageDetail(progress)}
                  completed={progress.completedLines}
                  total={progress.lineCount}
                  percent={progress.percent}
                  elapsedSecs={elapsedSecs}
                  unitLabel="lines"
                  onCancel={handleCancel}
                  testId="dubbing-progress"
                />
              )}

              {notice && !isRendering && (
                <div
                  role="status"
                  className="rounded-lg border border-line bg-well px-3 py-2.5 text-xs text-content-secondary"
                >
                  {notice}
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2.5 text-xs text-danger flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <section
                className="rounded-lg border border-line bg-surface overflow-hidden"
                data-testid="dubbing-result"
              >
                <div className="vf-panel-header">
                  <span className="flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-content-muted" />
                    Dub output
                  </span>
                  {result && (
                    <span className="text-2xs font-mono font-normal text-content-muted vf-tnum">
                      {result.response.total_duration_seconds.toFixed(1)}s ·{' '}
                      {result.response.sample_rate.toLocaleString()} Hz ·{' '}
                      {result.response.response_format.toUpperCase()}
                    </span>
                  )}
                </div>
                <div className="p-3.5 space-y-3">
                  {!result ? (
                    <div className="rounded-md border border-dashed border-line bg-well/60 p-5 text-center space-y-1.5">
                      <FileAudio className="w-6 h-6 text-content-muted mx-auto" />
                      <p className="text-xs text-content-secondary">
                        No dub rendered yet. Assign voices, then render the mixed WAV.
                      </p>
                      <p className="text-2xs text-content-muted">
                        Timing metadata returned by the renderer becomes a downloadable SRT.
                      </p>
                    </div>
                  ) : (
                    <>
                      <audio
                        controls
                        src={result.url}
                        className="w-full h-9"
                        data-testid="dubbing-audio-player"
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => downloadBlob(result.blob, result.filename)}
                          className="vf-btn vf-btn-primary h-8 px-3 text-xs"
                          data-testid="dubbing-download-wav"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Download WAV</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleDownloadSrt}
                          className="vf-btn h-8 px-3 text-xs"
                          data-testid="dubbing-download-srt"
                        >
                          <Captions className="w-3.5 h-3.5 text-content-muted" />
                          <span>Download SRT</span>
                        </button>
                      </div>
                      <div className="rounded-md border border-line bg-well overflow-hidden">
                        <div className="px-3 py-2 border-b border-line flex items-center justify-between text-2xs text-content-secondary">
                          <span className="font-medium">Per-line timing</span>
                          <span className="font-mono text-content-muted">
                            {result.response.lines.length} cues
                          </span>
                        </div>
                        <div className="max-h-64 overflow-y-auto vf-scroll divide-y divide-line/70">
                          {result.response.lines.map((line, idx) => {
                            const statusSpeaker =
                              result.roleSpeakers[idx] ||
                              findVoice(line.speaker)?.name ||
                              line.speaker;
                            return (
                              <div
                                key={`${line.start_seconds}-${idx}`}
                                className="px-3 py-2 text-2xs flex items-start justify-between gap-3"
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="font-mono text-content-muted vf-tnum shrink-0">
                                      {String(idx + 1).padStart(2, '0')}
                                    </span>
                                    <span className="font-medium text-content truncate">
                                      {statusSpeaker}
                                    </span>
                                    {!isSimpleMode && line.backend && (
                                      <span className="vf-chip text-2xs font-mono shrink-0">
                                        {getEngineBackendDisplayName(line.backend)}
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-content-secondary truncate mt-0.5">
                                    {result.texts[idx]}
                                  </p>
                                  {line.warnings && line.warnings.length > 0 && (
                                    <p className="text-caution mt-0.5">
                                      {line.warnings.join(' · ')}
                                    </p>
                                  )}
                                </div>
                                <div className="text-right font-mono text-content-muted vf-tnum shrink-0">
                                  <div>{line.start_seconds.toFixed(2)}s</div>
                                  <div className="text-content-secondary">
                                    +{line.duration_seconds.toFixed(2)}s
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>
      </div>

      <ConsentModal
        open={showEdgeConsent}
        eyebrow="Cloud engine disclosure"
        title="Edge-TTS sends text to Microsoft"
        icon={<Globe className="w-4 h-4" />}
        confirmLabel="I understand, render dub"
        checkboxLabel="I understand that Edge-TTS sends this dialogue over the internet to the Microsoft Edge online speech relay and is not an offline or private local engine."
        onClose={() => setShowEdgeConsent(false)}
        onConfirm={handleConfirmEdgeCloud}
        testId="edge-tts-cloud-modal"
      >
        <div className="space-y-2.5">
          <p>
            At least one cast role uses the{' '}
            <span className="font-semibold text-content">Microsoft Edge Cloud Relay</span>, not a
            local model. VoxForge sends those lines to Microsoft&apos;s online neural speech service
            and receives synthesized audio back.
          </p>
          <ul className="rounded-md bg-well border border-line p-2.5 space-y-1.5 text-2xs">
            <li>• Dialogue text leaves this device; do not dub confidential or regulated content.</li>
            <li>• Requires an active internet connection and is unavailable offline.</li>
            <li>• Use is subject to Microsoft&apos;s applicable service terms and availability.</li>
            <li>• Choose a local engine such as Piper or Kokoro for offline, private synthesis.</li>
          </ul>
          <p>
            Your acknowledgment is stored locally in this browser so you are not prompted on every
            render. Clear site data to show this warning again.
          </p>
        </div>
      </ConsentModal>
    </div>
  );
};
