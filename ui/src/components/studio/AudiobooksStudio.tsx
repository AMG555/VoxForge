import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Clock,
  Download,
  FileAudio,
  FileText,
  Globe,
  Loader2,
  Package,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
} from 'lucide-react';
import type {
  JobCheckpointManifest,
  JobTaskStatus,
  ManuscriptChapter,
  Voice,
} from '../../types';
import { api, isAbortError } from '../../services/api';
import {
  loadRenderedAudio,
  renderedAudioFingerprint,
  saveRenderedAudio,
} from '../../services/renderedAudioCache';
import { getEngineDisplayName } from '../../services/engineMetadata';
import { useAppSelector } from '../../store';
import { ScreenHeader } from '../common/ScreenHeader';
import { ConsentModal } from '../common/ConsentModal';
import { GenerationProgress } from '../common/GenerationProgress';
import { StudioSelect } from '../common/StudioControls';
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
import { isCustomVoice } from '../../utils/voiceHelpers';
import { sortVoicesFavoritesFirst } from '../../utils/voiceFavorites';
import {
  acknowledgeEdgeCloud,
  buildStoreZip,
  downloadBlob,
  hasEdgeCloudAcknowledgment,
  parseWavDurationMs,
  queueProgressPercent,
  sha256Hex,
  type QueueProgressStage,
} from '../../utils/studioHelpers';

interface AudiobooksStudioProps {
  voices: Voice[];
}

const MAX_MANUSCRIPT_BYTES = 10 * 1024 * 1024;

const SAMPLE_MANUSCRIPT = `# Chapter 1: The Harbor
The fog rolled over the pier before dawn. Mira checked the mooring lines one last time and listened to the water knock against the hull.

# Chapter 2: The Crossing
By sunrise the ferry had cleared the breakwater. On the far shore, a single lamp still burned in the lighthouse tower.`;

interface RenderedChapterAudio {
  blob: Blob;
  url: string;
  filename: string;
  durationMs: number;
  sha256: string;
}

interface ParsedBook {
  jobId: string;
  title: string;
  totalWords: number;
  totalChapters: number;
  estimatedMinutes: number;
  chapters: ManuscriptChapter[];
}

interface AudiobookQueueProgress {
  stage: QueueProgressStage;
  completed: number;
  total: number;
  chapterIndex: number;
  position: number;
}

function makeJobId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `audiobook-${Date.now().toString(36)}-${rand}`;
}

function safeFilenamePart(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || 'audiobook';
}

function chapterStatusOf(status: JobTaskStatus | undefined): 'pending' | 'rendering' | 'completed' | 'failed' {
  if (status === 'pending') return 'pending';
  if (status === 'rendering') return 'rendering';
  if (status && typeof status === 'object') {
    if ('completed' in status) return 'completed';
    if ('failed' in status) return 'failed';
  }
  return 'pending';
}

function statusError(status: JobTaskStatus | undefined): string {
  if (status && typeof status === 'object' && 'failed' in status) {
    return status.failed.error;
  }
  return '';
}

function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

function formatDurationLabel(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0 min';
  if (minutes < 1) return '<1 min';
  const rounded = Math.round(minutes);
  if (rounded < 60) return `${rounded} min`;
  const hrs = Math.floor(rounded / 60);
  const mins = rounded % 60;
  return mins ? `${hrs} hr ${mins} min` : `${hrs} hr`;
}

export const AudiobooksStudio: React.FC<AudiobooksStudioProps> = ({ voices }) => {
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const isSimpleMode = uiMode === 'simple';
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const [manuscriptText, setManuscriptText] = useState<string>('');
  const [title, setTitle] = useState<string>('');
  const [defaultVoiceId, setDefaultVoiceId] = useState<string>('');
  const [defaultSpeed, setDefaultSpeed] = useState<number>(1);
  const [defaultInstruct, setDefaultInstruct] = useState<string>('');
  const [chapterInstructByIndex, setChapterInstructByIndex] = useState<Record<number, string>>({});
  const [cueSuggestion, setCueSuggestion] = useState<CueSuggestionResult | null>(null);
  const [parsing, setParsing] = useState<boolean>(false);
  const [parseError, setParseError] = useState<string>('');
  const [book, setBook] = useState<ParsedBook | null>(null);
  const [manifest, setManifest] = useState<JobCheckpointManifest | null>(null);

  const [checkpoints, setCheckpoints] = useState<JobCheckpointManifest[]>([]);
  const [checkpointsLoading, setCheckpointsLoading] = useState<boolean>(false);
  const [checkpointsError, setCheckpointsError] = useState<string>('');
  const [resumingJobId, setResumingJobId] = useState<string | null>(null);

  const [renderingIndex, setRenderingIndex] = useState<number | null>(null);
  const [isRenderingAll, setIsRenderingAll] = useState<boolean>(false);
  const [renderProgress, setRenderProgress] = useState<AudiobookQueueProgress | null>(null);
  const [renderError, setRenderError] = useState<string>('');
  const [notice, setNotice] = useState<string>('');
  const [elapsedSecs, setElapsedSecs] = useState<number>(0);
  const [showEdgeConsent, setShowEdgeConsent] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [audioByIndex, setAudioByIndex] = useState<Record<number, RenderedChapterAudio>>({});

  const parseAbortRef = useRef<AbortController | null>(null);
  const renderAbortRef = useRef<AbortController | null>(null);
  const pendingRenderRef = useRef<(() => void) | null>(null);
  const audioUrlsRef = useRef<Record<number, string>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const manuscriptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const audioByIndexRef = useRef<Record<number, RenderedChapterAudio>>({});
  const hydrateTokenRef = useRef<number>(0);
  const bookRef = useRef<ParsedBook | null>(null);
  const anyRendering = renderingIndex !== null;

  useEffect(() => {
    audioByIndexRef.current = audioByIndex;
  }, [audioByIndex]);
  useEffect(() => {
    bookRef.current = book;
  }, [book]);

  // Pick a sensible default narrator once voices arrive.
  useEffect(() => {
    if (defaultVoiceId && voices.some((v) => v.id === defaultVoiceId)) return;
    if (voices.length === 0) return;
    const preferred =
      voices.find((v) => v.id === 'en-US-AriaNeural') ||
      voices.find((v) => v.engine_id !== 'edge-tts') ||
      voices[0];
    if (preferred) setDefaultVoiceId(preferred.id);
  }, [voices, defaultVoiceId]);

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

  const revokeAllAudioUrls = useCallback(() => {
    hydrateTokenRef.current += 1;
    for (const url of Object.values(audioUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    audioUrlsRef.current = {};
    audioByIndexRef.current = {};
    setAudioByIndex({});
  }, []);

  const clearChapterAudio = useCallback((indices: number[]) => {
    if (indices.length === 0) return;
    let changed = false;
    const next = { ...audioByIndexRef.current };
    for (const index of indices) {
      if (audioUrlsRef.current[index]) {
        URL.revokeObjectURL(audioUrlsRef.current[index]);
        delete audioUrlsRef.current[index];
      }
      if (index in next) {
        delete next[index];
        changed = true;
      }
    }
    if (changed) {
      audioByIndexRef.current = next;
      setAudioByIndex(next);
    }
  }, []);

  useEffect(
    () => () => {
      hydrateTokenRef.current += 1;
      parseAbortRef.current?.abort();
      renderAbortRef.current?.abort();
      for (const url of Object.values(audioUrlsRef.current)) {
        URL.revokeObjectURL(url);
      }
    },
    []
  );

  useEffect(() => {
    if (!anyRendering) return;
    setElapsedSecs(0);
    const timer = window.setInterval(() => setElapsedSecs((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [anyRendering]);

  const refreshCheckpoints = useCallback(async () => {
    setCheckpointsLoading(true);
    setCheckpointsError('');
    try {
      const jobs = await api.listJobCheckpoints();
      const sorted = [...jobs].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
      setCheckpoints(sorted);
    } catch (err: unknown) {
      setCheckpointsError(
        err instanceof Error ? err.message : 'Could not load saved audiobook checkpoints.'
      );
    } finally {
      setCheckpointsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshCheckpoints();
  }, [refreshCheckpoints]);

  const applyManifest = useCallback((next: JobCheckpointManifest) => {
    setManifest(next);
    setBook((prev) => {
      if (!prev) return prev;
      const byIndex = new Map(next.chapters.map((c) => [c.index, c]));
      return {
        ...prev,
        title: next.title || prev.title,
        totalChapters: next.total_chapters,
        chapters: prev.chapters.map((ch) => {
          const updated = byIndex.get(ch.index);
          return updated ? { ...ch, status: updated.status, voice_id: updated.voice_id, speed: updated.speed } : ch;
        }),
      };
    });
  }, []);

  const handleFile = async (file: File | null) => {
    if (!file) return;
    setParseError('');
    if (file.size > MAX_MANUSCRIPT_BYTES) {
      setParseError('Manuscript file exceeds the 10 MB upload limit. Split the book into volumes.');
      return;
    }
    try {
      const text = await file.text();
      if (!text.trim()) {
        setParseError('That file is empty.');
        return;
      }
      setManuscriptText(text);
      if (!title.trim()) {
        setTitle(file.name.replace(/\.(txt|md|markdown)$/i, ''));
      }
    } catch (err: unknown) {
      setParseError(err instanceof Error ? err.message : 'Could not read that file.');
    }
  };

  const handleParse = async () => {
    if (parsing) return;
    if (!manuscriptText.trim()) {
      setParseError('Paste a manuscript or upload a .txt / .md file first.');
      return;
    }
    if (!defaultVoiceId) {
      setParseError('Choose a narrator voice first.');
      return;
    }
    const controller = new AbortController();
    parseAbortRef.current = controller;
    setParsing(true);
    setParseError('');
    setRenderError('');
    setNotice('');
    try {
      const jobId = makeJobId();
      const result = await api.parseManuscript({
        manuscript_text: manuscriptText,
        title: title.trim() || undefined,
        default_voice: defaultVoiceId,
        default_speed: defaultSpeed,
        job_id: jobId,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result.chapters.length === 0) {
        setParseError('No readable chapters were found in that manuscript.');
        return;
      }
      revokeAllAudioUrls();
      const parsedBook: ParsedBook = {
        jobId,
        title: result.title || title.trim() || 'Untitled Audiobook',
        totalWords: result.total_words,
        totalChapters: result.total_chapters || result.chapters.length,
        estimatedMinutes: result.estimated_duration_minutes,
        chapters: result.chapters,
      };
      setBook(parsedBook);
      setManifest(result.manifest ?? null);
      setChapterInstructByIndex({});
      void hydrateBookAudioFromCache(parsedBook);
      setNotice(
        `Parsed ${parsedBook.totalChapters} chapter${parsedBook.totalChapters === 1 ? '' : 's'} · ${parsedBook.totalWords.toLocaleString()} words.${isSimpleMode ? '' : ` Checkpoint registered as ${jobId}.`}`
      );
      void refreshCheckpoints();
    } catch (err: unknown) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setParseError(err instanceof Error ? err.message : 'Manuscript parse failed.');
    } finally {
      if (parseAbortRef.current === controller) parseAbortRef.current = null;
      setParsing(false);
    }
  };

  const resolveModelForVoice = useCallback(
    (voiceId: string): string | undefined => {
      const voice = voices.find((v) => v.id === voiceId);
      if (voice?.engine_id) return voice.engine_id;
      if (voice && isCustomVoice(voice)) return 'qwen3-tts';
      if (/^(qwen3|cloned-|qwen3-cloned-|designed-|blended-|persona-|custom-)/i.test(voiceId)) {
        return 'qwen3-tts';
      }
      if (/-Neural$/i.test(voiceId)) return 'edge-tts';
      return undefined;
    },
    [voices]
  );

  const usesEdgeCloud = useCallback(
    (chapter: ManuscriptChapter): boolean => {
      const id = chapter.voice_id || defaultVoiceId;
      const voice = voices.find((v) => v.id === id);
      if (voice) return voice.engine_id === 'edge-tts';
      return /-Neural$/i.test(id) || resolveModelForVoice(id) === 'edge-tts';
    },
    [voices, defaultVoiceId, resolveModelForVoice]
  );

  const chapterCacheKey = useCallback(
    async (params: {
      text: string;
      voiceId: string;
      speed: number;
      model?: string;
      instruct?: string;
    }) => {
      const instruct = cleanInstructValue(params.instruct);
      // Omit instruct when empty so existing cached chapter hashes stay byte-identical.
      const fingerprint = await renderedAudioFingerprint({
        kind: 'audiobook-chapter',
        text: params.text,
        voice: params.voiceId,
        model: params.model ?? null,
        speed: params.speed,
        ...(instruct ? { instruct } : {}),
      });
      return `audiobook:${fingerprint}`;
    },
    []
  );

  const hydrateBookAudioFromCache = useCallback(
    async (targetBook: ParsedBook) => {
      const token = ++hydrateTokenRef.current;
      const restored: Array<{ chapter: ManuscriptChapter; audio: RenderedChapterAudio }> = [];
      for (const chapter of targetBook.chapters) {
        if (token !== hydrateTokenRef.current) return;
        const voiceId = chapter.voice_id || defaultVoiceId;
        if (!voiceId || !chapter.text.trim()) continue;
        const speed = chapter.speed ?? defaultSpeed;
        const instruct = cleanInstructValue(
          chapterInstructByIndex[chapter.index] ?? defaultInstruct
        );
        const key = await chapterCacheKey({
          text: chapter.text,
          voiceId,
          speed,
          model: resolveModelForVoice(voiceId),
          instruct,
        });
        const cached = await loadRenderedAudio(key);
        if (!cached) continue;
        const meta = (cached.meta || {}) as {
          durationMs?: number;
          sha256?: string;
          warnings?: string[];
        };
        let durationMs = typeof meta.durationMs === 'number' ? meta.durationMs : null;
        let sha256 = typeof meta.sha256 === 'string' ? meta.sha256 : '';
        if (durationMs === null || !sha256) {
          const buffer = await cached.blob.arrayBuffer();
          if (durationMs === null) durationMs = parseWavDurationMs(buffer) ?? 0;
          if (!sha256) sha256 = await sha256Hex(buffer);
        }
        const numbered = String(chapter.index + 1).padStart(3, '0');
        const filename = `${safeFilenamePart(targetBook.title)}-chapter-${numbered}.wav`;
        const url = URL.createObjectURL(cached.blob);
        restored.push({
          chapter,
          audio: { blob: cached.blob, url, filename, durationMs, sha256 },
        });
      }
      if (token !== hydrateTokenRef.current) {
        restored.forEach(({ audio }) => URL.revokeObjectURL(audio.url));
        return 0;
      }
      if (restored.length === 0) return 0;
      const next = { ...audioByIndexRef.current };
      restored.forEach(({ chapter, audio }) => {
        if (next[chapter.index]?.url) URL.revokeObjectURL(next[chapter.index].url);
        if (audioUrlsRef.current[chapter.index]) {
          URL.revokeObjectURL(audioUrlsRef.current[chapter.index]);
        }
        next[chapter.index] = audio;
        audioUrlsRef.current[chapter.index] = audio.url;
      });
      audioByIndexRef.current = next;
      setAudioByIndex(next);
      return restored.length;
    },
    [chapterCacheKey, chapterInstructByIndex, defaultInstruct, defaultSpeed, defaultVoiceId, resolveModelForVoice]
  );

  const renderOneChapter = async (
    chapter: ManuscriptChapter,
    controller: AbortController,
    onStage?: (stage: QueueProgressStage) => void
  ): Promise<void> => {
    const currentBook = bookRef.current;
    if (!currentBook) throw new Error('No parsed manuscript is loaded.');
    const voiceId = chapter.voice_id || defaultVoiceId;
    if (!voiceId) throw new Error('No narrator voice is selected.');
    if (!chapter.text.trim()) throw new Error(`Chapter ${chapter.index + 1} has no text to render.`);

    const speed = chapter.speed ?? defaultSpeed;
    const instruct = cleanInstructValue(
      chapterInstructByIndex[chapter.index] ?? defaultInstruct
    );
    const model = resolveModelForVoice(voiceId);
    const cacheKey = await chapterCacheKey({
      text: chapter.text,
      voiceId,
      speed,
      model,
      instruct,
    });
    if (controller.signal.aborted) return;

    let blob: Blob | null = null;
    let warningsText = '';
    let cachedDurationMs: number | null = null;
    let cachedSha256 = '';
    const cached = await loadRenderedAudio(cacheKey);
    if (controller.signal.aborted) return;
    if (cached) {
      blob = cached.blob;
      const meta = (cached.meta || {}) as {
        durationMs?: number;
        sha256?: string;
        warnings?: string[];
      };
      warningsText = Array.isArray(meta.warnings) ? meta.warnings.join(' ') : '';
      cachedDurationMs = typeof meta.durationMs === 'number' ? meta.durationMs : null;
      cachedSha256 = typeof meta.sha256 === 'string' ? meta.sha256 : '';
    } else {
      const result = await api.synthesizeDirectWithMeta({
        input: chapter.text,
        voice: voiceId,
        model,
        speed,
        ...(instruct ? { instruct } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      blob = result.blob;
      const warnings =
        result.metadata.warnings && result.metadata.warnings.length > 0
          ? result.metadata.warnings.join(' ')
          : '';
      warningsText = warnings;
    }
    if (!blob) return;

    onStage?.('saving');
    const buffer = await blob.arrayBuffer();
    const sha256 = cachedSha256 || (await sha256Hex(buffer));
    const durationMs = cachedDurationMs ?? parseWavDurationMs(buffer) ?? 0;
    const numbered = String(chapter.index + 1).padStart(3, '0');
    const filename = `${safeFilenamePart(currentBook.title)}-chapter-${numbered}.wav`;
    const outputPath = `voxforge-audiobooks/${currentBook.jobId}/chapter-${numbered}.wav`;

    if (audioUrlsRef.current[chapter.index]) {
      URL.revokeObjectURL(audioUrlsRef.current[chapter.index]);
    }
    const url = URL.createObjectURL(blob);
    audioUrlsRef.current[chapter.index] = url;
    const nextAudio: RenderedChapterAudio = { blob, url, filename, durationMs, sha256 };
    audioByIndexRef.current = { ...audioByIndexRef.current, [chapter.index]: nextAudio };
    setAudioByIndex(audioByIndexRef.current);

    if (warningsText) {
      setNotice(`Chapter ${chapter.index + 1}: ${warningsText}`);
    }
    if (!cached) {
      await saveRenderedAudio(cacheKey, blob, {
        durationMs,
        sha256,
        warnings: warningsText ? [warningsText] : [],
      });
    }

    try {
      onStage?.('checkpointing');
      const updated = await api.completeChapter(currentBook.jobId, {
        chapter_index: chapter.index,
        output_path: outputPath,
        duration_ms: durationMs,
        sha256,
      });
      applyManifest(updated);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'checkpoint update failed';
      throw new Error(
        `Chapter ${chapter.index + 1} audio is ready in this session, but the server checkpoint could not be updated (${msg}). It may render again after reload.`
      );
    }
  };

  const runQueue = async (indices: number[]) => {
    const currentBook = bookRef.current;
    if (!currentBook) return;
    const controller = new AbortController();
    renderAbortRef.current = controller;
    setRenderError('');
    setNotice('');
    setIsRenderingAll(indices.length > 1);
    const total = indices.length;
    setRenderProgress({
      stage: 'synthesizing',
      completed: 0,
      total,
      chapterIndex: indices[0] ?? 0,
      position: total > 0 ? 1 : 0,
    });
    try {
      for (let pos = 0; pos < indices.length; pos++) {
        const index = indices[pos];
        if (controller.signal.aborted) break;
        const chapter = currentBook.chapters.find((c) => c.index === index);
        if (!chapter) continue;
        setRenderingIndex(index);
        setRenderProgress({
          stage: 'synthesizing',
          completed: pos,
          total,
          chapterIndex: index,
          position: pos + 1,
        });
        await renderOneChapter(chapter, controller, (stage) => {
          if (controller.signal.aborted) return;
          setRenderProgress({
            stage,
            completed: pos,
            total,
            chapterIndex: index,
            position: pos + 1,
          });
        });
        if (controller.signal.aborted) break;
        setRenderProgress({
          stage: 'synthesizing',
          completed: pos + 1,
          total,
          chapterIndex: index,
          position: pos + 1,
        });
      }
      if (controller.signal.aborted) {
        setNotice('Render cancelled. Finished chapters remain checkpointed.');
      } else {
        setNotice(
          indices.length === 1
            ? `Rendered and checkpointed chapter ${indices[0] + 1}.`
            : `Rendered and checkpointed ${indices.length} chapters.`
        );
        void refreshCheckpoints();
      }
    } catch (err: unknown) {
      if (isAbortError(err) || controller.signal.aborted) {
        setNotice('Render cancelled. Finished chapters remain checkpointed.');
      } else {
        setRenderError(err instanceof Error ? err.message : 'Chapter render failed.');
        void refreshCheckpoints();
      }
    } finally {
      if (renderAbortRef.current === controller) renderAbortRef.current = null;
      setRenderingIndex(null);
      setIsRenderingAll(false);
      setRenderProgress(null);
    }
  };

  const pendingIndices = useCallback((indices: number[]): number[] => {
    const current = audioByIndexRef.current;
    return indices.filter((idx) => !current[idx]);
  }, []);

  const requestRender = (indices: number[]) => {
    if (renderingIndex !== null) return;
    const currentBook = bookRef.current;
    if (!currentBook) return;
    const queue = pendingIndices(indices);
    if (queue.length === 0) {
      setNotice('Those chapters are already rendered in this session.');
      return;
    }
    const chapters = queue
      .map((idx) => currentBook.chapters.find((c) => c.index === idx))
      .filter((c): c is ManuscriptChapter => Boolean(c));
    const needsEdgeConsent = chapters.some((c) => usesEdgeCloud(c));
    if (needsEdgeConsent && !hasEdgeCloudAcknowledgment()) {
      pendingRenderRef.current = () => void runQueue(queue);
      setShowEdgeConsent(true);
      return;
    }
    void runQueue(queue);
  };

  const handleConfirmEdgeCloud = () => {
    acknowledgeEdgeCloud();
    setShowEdgeConsent(false);
    const action = pendingRenderRef.current;
    pendingRenderRef.current = null;
    action?.();
  };

  const handleCancelRender = () => {
    renderAbortRef.current?.abort();
    renderAbortRef.current = null;
  };

  const handleCancelParse = () => {
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    setParsing(false);
  };

  const remainingIndices = useMemo(() => {
    if (!book) return [];
    return book.chapters
      .filter(
        (ch) =>
          // Server checkpoints only store metadata — after a reload or on a
          // resumed job there is no in-browser audio yet, so those chapters
          // must stay re-renderable in bulk to rebuild the export.
          chapterStatusOf(ch.status) !== 'completed' || !audioByIndex[ch.index]
      )
      .map((ch) => ch.index);
  }, [book, audioByIndex]);

  const renderedCount = Object.keys(audioByIndex).length;

  const handleResumeCheckpoint = async (job: JobCheckpointManifest) => {
    if (resumingJobId || renderingIndex !== null) return;
    setResumingJobId(job.job_id);
    setParseError('');
    setRenderError('');
    setCheckpointsError('');
    try {
      const response = await api.resumeJob(job.job_id);
      revokeAllAudioUrls();
      const m = response.manifest;
      const parsedBook: ParsedBook = {
        jobId: m.job_id,
        title: m.title,
        totalWords: m.chapters.reduce((sum, c) => sum + wordCount(c.text), 0),
        totalChapters: m.total_chapters,
        estimatedMinutes: m.chapters.reduce((sum, c) => sum + wordCount(c.text), 0) / 150,
        chapters: m.chapters.map((c) => ({ ...c })),
      };
      setBook(parsedBook);
      setManifest(m);
      setTitle(m.title);
      if (m.chapters[0]?.voice_id) setDefaultVoiceId(m.chapters[0].voice_id);
      if (typeof m.chapters[0]?.speed === 'number') setDefaultSpeed(m.chapters[0].speed);
      void hydrateBookAudioFromCache(parsedBook);
      setNotice(
        response.is_finished
          ? `Checkpoint "${m.title}" is complete on the server. Chapters cached in this browser are restored automatically; any chapter without local audio can be re-rendered to export again.`
          : `Resumed "${m.title}" from checkpoint — ${m.completed_chapters}/${m.total_chapters} chapters already completed, ${response.remaining_indices.length} remaining. Cached chapters restore locally; uncached chapters can be re-rendered.`
      );
    } catch (err: unknown) {
      setCheckpointsError(
        err instanceof Error ? err.message : 'Could not resume that checkpoint.'
      );
    } finally {
      setResumingJobId(null);
    }
  };

  const handleExportZip = async () => {
    if (!book || exporting) return;
    const entries = Object.entries(audioByIndex)
      .map(([key, audio]) => ({ index: Number(key), audio }))
      .sort((a, b) => a.index - b.index);
    if (entries.length === 0) {
      setRenderError('Render at least one chapter before exporting.');
      return;
    }
    setExporting(true);
    setRenderError('');
    try {
      const zipEntries = [];
      for (const { audio } of entries) {
        const bytes = new Uint8Array(await audio.blob.arrayBuffer());
        zipEntries.push({ name: audio.filename, bytes });
      }
      const manifestJson = JSON.stringify(
        {
          title: book.title,
          job_id: book.jobId,
          exported_at: new Date().toISOString(),
          chapters: entries.map(({ index, audio }) => ({
            index,
            title: book.chapters.find((c) => c.index === index)?.title ?? `Chapter ${index + 1}`,
            file: audio.filename,
            duration_ms: audio.durationMs,
            sha256: audio.sha256,
          })),
        },
        null,
        2
      );
      zipEntries.push({
        name: 'manifest.json',
        bytes: new TextEncoder().encode(manifestJson),
      });
      const zipBytes = buildStoreZip(zipEntries);
      const zipBlob = new Blob([zipBytes], { type: 'application/zip' });
      downloadBlob(zipBlob, `${safeFilenamePart(book.title)}-audiobook.zip`);
    } catch (err: unknown) {
      setRenderError(err instanceof Error ? err.message : 'Could not build the audiobook archive.');
    } finally {
      setExporting(false);
    }
  };

  const defaultVoice = voices.find((v) => v.id === defaultVoiceId);
  const defaultIsCloud = defaultVoice?.engine_id === 'edge-tts';
  const queuePercent = renderProgress
    ? queueProgressPercent(renderProgress.stage, renderProgress.completed, renderProgress.total)
    : 0;
  const renderingChapter = renderProgress
    ? book?.chapters.find((c) => c.index === renderProgress.chapterIndex)
    : undefined;
  const queueStageLabel = !renderProgress
    ? 'Preparing render'
    : renderProgress.stage === 'saving'
    ? 'Saving WAV and computing SHA-256'
    : renderProgress.stage === 'checkpointing'
    ? 'Updating server checkpoint'
    : 'Synthesizing chapter audio';
  const queueDetail = renderProgress
    ? `Chapter ${renderProgress.position} of ${renderProgress.total}${
        renderingChapter ? ` · ${renderingChapter.title}` : ''
      }`
    : undefined;

  return (
    <div className="flex-1 flex flex-col h-full min-w-0 bg-app text-content overflow-hidden">
      <ScreenHeader
        overline="Longform"
        title="Audiobooks"
        icon={<BookOpen className="w-4 h-4 text-brand" />}
        description={
          isSimpleMode
            ? 'Parse a manuscript into chapters, render each chapter to WAV, and download a ZIP when done.'
            : 'Parse a manuscript into chapters, render each chapter to WAV, and keep server-side checkpoints so interrupted books resume where they left off.'
        }
        actions={
          <>
            {book && renderedCount > 0 && (
              <button
                type="button"
                onClick={() => void handleExportZip()}
                disabled={exporting || anyRendering}
                className="vf-btn h-8 text-xs disabled:opacity-50"
                data-testid="audiobook-export-button"
              >
                {exporting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Package className="w-3.5 h-3.5 text-content-muted" />
                )}
                <span>Export ZIP ({renderedCount})</span>
              </button>
            )}
            {book && (
              <button
                type="button"
                onClick={() => requestRender(remainingIndices)}
                disabled={
                  anyRendering || remainingIndices.length === 0 || parseError.length > 0
                }
                className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
                data-testid="audiobook-render-remaining-button"
              >
                {anyRendering ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Rendering {queuePercent}%</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Render remaining ({remainingIndices.length})</span>
                  </>
                )}
              </button>
            )}
          </>
        }
      />

      <div className="flex-1 min-h-0 overflow-y-auto vf-scroll">
        <div className="max-w-[1360px] mx-auto p-4 sm:p-5 lg:p-6 space-y-4">
          <div className="rounded-lg border border-line bg-well px-3.5 py-2.5 text-2xs text-content-secondary flex items-start gap-2.5">
            <AlertTriangle className="w-3.5 h-3.5 text-caution shrink-0 mt-0.5" />
            <p>
              {isSimpleMode ? (
                <>
                  <span className="text-content font-medium">Keep your audio safe.</span>{' '}
                  Chapters are created right in this tab — download the ZIP before closing to save all audio files.
                </>
              ) : (
                <>
                  <span className="text-content font-medium">Browser-rendered audiobook workflow.</span>{' '}
                  Chapters are synthesized one at a time in this tab and checkpointed to the server after
                  each finished WAV. The server remembers which chapters are done, but not the audio
                  files themselves — export a ZIP before closing the tab.
                </>
              )}
            </p>
          </div>

          <div
            className={`grid grid-cols-1 gap-4 items-start ${
              isSimpleMode ? '' : 'xl:grid-cols-[minmax(0,1.25fr)_minmax(0,0.75fr)]'
            }`}
          >
            <div className="space-y-4 min-w-0">
              <section className="rounded-lg border border-line bg-surface overflow-hidden">
                <div className="vf-panel-header">
                  <span className="flex items-center gap-2">
                    <FileText className="w-3.5 h-3.5 text-content-muted" />
                    Manuscript
                  </span>
                  <span className="text-2xs font-mono font-normal text-content-muted vf-tnum">
                    {manuscriptText.length.toLocaleString()} chars
                  </span>
                </div>
                <div className="p-3.5 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_160px_190px] gap-3">
                    <div>
                      <label htmlFor="audiobook-title" className="vf-label block mb-1">
                        Book title
                      </label>
                      <input
                        id="audiobook-title"
                        type="text"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder="Untitled Audiobook"
                        className="vf-input h-8 text-xs select-text"
                        data-testid="audiobook-title-input"
                      />
                    </div>
                    <div>
                      <label htmlFor="audiobook-speed" className="vf-label block mb-1">
                        Speed ({defaultSpeed.toFixed(2)}×)
                      </label>
                      <input
                        id="audiobook-speed"
                        type="range"
                        min={0.5}
                        max={2}
                        step={0.05}
                        value={defaultSpeed}
                        onChange={(e) => setDefaultSpeed(Number(e.target.value))}
                        className="w-full h-8 accent-[var(--vf-amber)]"
                      />
                    </div>
                    <div>
                      <label htmlFor="audiobook-delivery" className="vf-label block mb-1">
                        Delivery style
                      </label>
                      <DeliveryStyleSelect
                        id="audiobook-delivery"
                        value={defaultInstruct}
                        onChange={(next) => {
                          if (next === defaultInstruct) return;
                          setDefaultInstruct(next);
                          const currentBook = bookRef.current;
                          if (currentBook) {
                            const inherited = currentBook.chapters
                              .filter((ch) => !(ch.index in chapterInstructByIndex))
                              .map((ch) => ch.index);
                            clearChapterAudio(inherited);
                          }
                        }}
                        ariaLabel="Default audiobook delivery style"
                        testId="audiobook-delivery-select"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="audiobook-voice" className="vf-label block mb-1">
                      Narrator voice
                    </label>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <StudioSelect
                        value={defaultVoiceId}
                        onChange={setDefaultVoiceId}
                        options={voiceOptions}
                        placeholder="Choose narrator voice…"
                        aria-label="Default narrator voice"
                        searchable
                        size="sm"
                        className="flex-1 min-w-0"
                      />
                      <div className="flex items-center gap-2 shrink-0">
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".txt,.md,.markdown,text/plain,text/markdown"
                          className="sr-only"
                          aria-label="Upload manuscript file"
                          onChange={(e) => {
                            const file = e.target.files?.[0] || null;
                            void handleFile(file);
                            e.target.value = '';
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="vf-btn h-8 px-3 text-xs"
                          data-testid="audiobook-upload-button"
                        >
                          <Upload className="w-3.5 h-3.5 text-content-muted" />
                          <span>Upload file</span>
                        </button>
                      </div>
                    </div>
                    {defaultIsCloud && (
                      <p className="mt-1.5 text-2xs text-content-muted flex items-center gap-1.5">
                        <Globe className="w-3 h-3 text-brand shrink-0" />
                        Edge-TTS sends chapter text to Microsoft&apos;s online relay — you will be
                        asked to confirm before rendering.
                      </p>
                    )}
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label htmlFor="audiobook-manuscript" className="vf-label">
                        Manuscript text (Markdown headings or Chapter N lines split chapters)
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          setManuscriptText(SAMPLE_MANUSCRIPT);
                          setTitle('The Harbor');
                          setParseError('');
                        }}
                        className="text-2xs text-content-secondary hover:text-content hover:underline shrink-0"
                      >
                        Load sample
                      </button>
                    </div>
                    <textarea
                      ref={manuscriptTextareaRef}
                      id="audiobook-manuscript"
                      value={manuscriptText}
                      onChange={(e) => {
                        setManuscriptText(e.target.value);
                        setParseError('');
                        if (cueSuggestion) setCueSuggestion(null);
                      }}
                      rows={9}
                      placeholder={'# Chapter 1\nThe fog rolled over the pier before dawn…'}
                      className="vf-input w-full p-3 text-xs font-mono resize-y leading-relaxed select-text"
                      data-testid="audiobook-manuscript-input"
                    />
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <TimelineCueChipRow
                        onInsert={(tag) =>
                          insertCueIntoTextarea(
                            manuscriptTextareaRef.current,
                            manuscriptText,
                            tag,
                            (next) => {
                              setManuscriptText(next);
                              setParseError('');
                            }
                          )
                        }
                        label="Cues"
                        ariaLabel="Insert emotion or delivery cue at cursor in manuscript"
                        testIdPrefix="audiobook-chip"
                      />
                      <button
                        type="button"
                        disabled={!manuscriptText.trim()}
                        onClick={() => setCueSuggestion(suggestExpressionCues(manuscriptText))}
                        data-testid="audiobook-suggest-cues-button"
                        className="vf-btn h-7 px-2.5 text-2xs shrink-0 disabled:opacity-40"
                        title="Preview suggested [whisper], [pause], and vocal cues (nothing changes until you click Apply)"
                      >
                        <Sparkles className="w-3 h-3 text-brand" />
                        <span>Suggest cues</span>
                      </button>
                    </div>
                    {cueSuggestion && (
                      <div className="mt-2">
                        <CueSuggestionBanner
                          suggestion={cueSuggestion}
                          testId="audiobook-cue-suggestion"
                          onApply={() => {
                            if (cueSuggestion.changes.length > 0) {
                              setManuscriptText(cueSuggestion.suggestedText);
                            }
                            if (cueSuggestion.suggestedPreset && !defaultInstruct) {
                              setDefaultInstruct(cueSuggestion.suggestedPreset);
                              const currentBook = bookRef.current;
                              if (currentBook) {
                                const inherited = currentBook.chapters
                                  .filter((ch) => !(ch.index in chapterInstructByIndex))
                                  .map((ch) => ch.index);
                                clearChapterAudio(inherited);
                              }
                            }
                            setCueSuggestion(null);
                          }}
                          onDismiss={() => setCueSuggestion(null)}
                        />
                      </div>
                    )}
                  </div>

                  {parseError && (
                    <div
                      role="alert"
                      className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger flex items-start gap-2"
                    >
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{parseError}</span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleParse()}
                      disabled={parsing || anyRendering || !manuscriptText.trim()}
                      className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
                      data-testid="audiobook-parse-button"
                    >
                      {parsing ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Parsing…</span>
                        </>
                      ) : (
                        <>
                          <BookOpen className="w-3.5 h-3.5" />
                          <span>Parse chapters</span>
                        </>
                      )}
                    </button>
                    {parsing && (
                      <button
                        type="button"
                        onClick={handleCancelParse}
                        className="vf-btn vf-tint-danger h-8 px-3 text-xs"
                      >
                        <Square className="w-3 h-3 fill-current" />
                        <span>Cancel</span>
                      </button>
                    )}
                    {book && !parsing && (
                      <span className="text-2xs font-mono text-content-muted truncate">
                        {book.chapters.length} chapters · {book.totalWords.toLocaleString()} words ·
                        ~{formatDurationLabel(book.estimatedMinutes)}
                      </span>
                    )}
                  </div>
                </div>
              </section>

              {book && (
                <section className="rounded-lg border border-line bg-surface overflow-hidden">
                  <div className="vf-panel-header">
                    <span className="flex items-center gap-2">
                      <Clock className="w-3.5 h-3.5 text-content-muted" />
                      Chapters — {book.title}
                    </span>
                    <span className="vf-chip text-2xs font-mono font-normal">
                      {manifest
                        ? `${manifest.completed_chapters}/${manifest.total_chapters} checkpointed`
                        : `${remainingIndices.length} remaining`}
                    </span>
                  </div>
                  <div className="p-3.5 space-y-2.5">
                    {anyRendering && renderProgress && (
                      <GenerationProgress
                        title={
                          isRenderingAll ? 'Rendering audiobook chapters' : 'Rendering chapter'
                        }
                        stageLabel={queueStageLabel}
                        detail={queueDetail}
                        completed={renderProgress.completed}
                        total={renderProgress.total}
                        percent={queuePercent}
                        elapsedSecs={elapsedSecs}
                        unitLabel="chapters"
                        onCancel={handleCancelRender}
                        testId="audiobook-progress"
                      />
                    )}
                    {notice && (
                      <div
                        role="status"
                        className="rounded-md border border-line bg-well px-3 py-2 text-2xs text-content-secondary"
                      >
                        {isSimpleMode
                          ? notice.replace(/\s*Checkpoint registered as [^.]+\./, '')
                          : notice}
                      </div>
                    )}
                    {renderError && (
                      <div
                        role="alert"
                        className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger flex items-start gap-2"
                      >
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{renderError}</span>
                      </div>
                    )}
                    <div className="rounded-md border border-line bg-well divide-y divide-line/70 overflow-hidden">
                      {book.chapters.map((chapter) => {
                        const status = chapterStatusOf(chapter.status);
                        const audio = audioByIndex[chapter.index];
                        const words = wordCount(chapter.text);
                        const isRenderingThis = renderingIndex === chapter.index;
                        const failure = statusError(chapter.status);
                        const voiceForChapter = chapter.voice_id || defaultVoiceId;
                        const voiceName =
                          voices.find((v) => v.id === voiceForChapter)?.name || voiceForChapter;
                        return (
                          <div key={chapter.index} className="px-3 py-2.5 space-y-2">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-2xs font-mono text-content-muted vf-tnum shrink-0">
                                    {String(chapter.index + 1).padStart(2, '0')}
                                  </span>
                                  <span className="text-xs font-medium text-content truncate">
                                    {chapter.title}
                                  </span>
                                  {status === 'completed' && (
                                    <span className="vf-chip text-2xs font-mono font-normal text-success inline-flex items-center gap-1 shrink-0">
                                      <CheckCircle2 className="w-3 h-3" />
                                      {audio ? 'Rendered' : 'Checkpointed'}
                                    </span>
                                  )}
                                  {isRenderingThis && (
                                    <span className="vf-chip vf-chip-amber text-2xs font-mono font-normal inline-flex items-center gap-1 shrink-0">
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                      Rendering {elapsedSecs}s
                                    </span>
                                  )}
                                  {status === 'failed' && (
                                    <span className="vf-chip text-2xs font-mono font-normal text-danger shrink-0">
                                      Failed
                                    </span>
                                  )}
                                </div>
                                <p className="text-2xs text-content-muted mt-0.5 font-mono">
                                  {words.toLocaleString()} words · ~
                                  {formatDurationLabel(words / 150)} · {voiceName} ·{' '}
                                  {(chapter.speed ?? defaultSpeed).toFixed(2)}×
                                </p>
                                {status === 'failed' && failure && (
                                  <p className="text-2xs text-danger mt-0.5">{failure}</p>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <DeliveryStyleSelect
                                  value={chapterInstructByIndex[chapter.index] ?? defaultInstruct}
                                  onChange={(next) => {
                                    const prevEffective =
                                      chapterInstructByIndex[chapter.index] ?? defaultInstruct;
                                    setChapterInstructByIndex((prev) => ({
                                      ...prev,
                                      [chapter.index]: next,
                                    }));
                                    if (next !== prevEffective) {
                                      clearChapterAudio([chapter.index]);
                                    }
                                  }}
                                  ariaLabel={`Delivery style for ${chapter.title}`}
                                  compact
                                  testId={`audiobook-chapter-delivery-${chapter.index}`}
                                />
                                {audio && (
                                  <button
                                    type="button"
                                    onClick={() => downloadBlob(audio.blob, audio.filename)}
                                    className="vf-btn h-7 px-2.5 text-2xs"
                                    title={`Download ${audio.filename}`}
                                  >
                                    <Download className="w-3 h-3 text-content-muted" />
                                    <span>WAV</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => requestRender([chapter.index])}
                                  disabled={anyRendering || Boolean(audio)}
                                  className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-50"
                                  data-testid={`audiobook-render-chapter-${chapter.index}`}
                                >
                                  {audio ? (
                                    <>
                                      <CheckCircle2 className="w-3 h-3 text-success" />
                                      <span>Done</span>
                                    </>
                                  ) : (
                                    <>
                                      <Play className="w-3 h-3 fill-current" />
                                      <span>Render</span>
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>
                            {audio && (
                              <div className="flex flex-wrap items-center gap-2">
                                <audio
                                  controls
                                  preload="none"
                                  src={audio.url}
                                  className="h-8 flex-1 min-w-[180px] max-w-md"
                                  data-testid={`audiobook-audio-${chapter.index}`}
                                />
                                <span className="text-2xs font-mono text-content-muted vf-tnum">
                                  {(audio.durationMs / 1000).toFixed(1)}s
                                  {!isSimpleMode && (
                                    <> · {audio.sha256.slice(0, 10)}…</>
                                  )}
                                </span>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </section>
              )}
            </div>

            <aside className="space-y-4 min-w-0">
              <section className="rounded-lg border border-line bg-surface overflow-hidden">
                <div className="vf-panel-header">
                  <span className="flex items-center gap-2">
                    <RotateCcw className="w-3.5 h-3.5 text-content-muted" />
                    {isSimpleMode ? 'Saved progress' : 'Saved checkpoints'}
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshCheckpoints()}
                    disabled={checkpointsLoading}
                    className="text-2xs text-content-secondary hover:text-content hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${checkpointsLoading ? 'animate-spin' : ''}`}
                    />
                    Refresh
                  </button>
                </div>
                <div className="p-3.5 space-y-2.5">
                  {checkpointsError && (
                    <div
                      role="alert"
                      className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-2xs text-danger"
                    >
                      {checkpointsError}
                    </div>
                  )}
                  {checkpointsLoading && checkpoints.length === 0 ? (
                    <p className="text-2xs text-content-muted">{isSimpleMode ? 'Loading saved progress…' : 'Loading saved checkpoints…'}</p>
                  ) : checkpoints.length === 0 ? (
                    <div className="rounded-md border border-dashed border-line bg-well/60 p-4 text-center space-y-1">
                      <FileAudio className="w-5 h-5 text-content-muted mx-auto" />
                      <p className="text-2xs text-content-secondary">
                        {isSimpleMode
                          ? 'No saved books yet. Parse a manuscript to start.'
                          : 'No audiobook checkpoints yet. Parse a manuscript to register one.'}
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2 max-h-[420px] overflow-y-auto vf-scroll pr-0.5">
                      {checkpoints.map((cp) => {
                        const pct =
                          cp.total_chapters > 0
                            ? Math.round((cp.completed_chapters / cp.total_chapters) * 100)
                            : 0;
                        const isCurrent = book?.jobId === cp.job_id;
                        return (
                          <div
                            key={cp.job_id}
                            className={`rounded-md border px-2.5 py-2 space-y-1.5 ${
                              isCurrent
                                ? 'border-brand/40 bg-brand/5'
                                : 'border-line bg-well/70'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="text-xs font-medium text-content truncate" title={cp.title}>
                                  {cp.title}
                                </div>
                                {!isSimpleMode && (
                                  <div className="text-2xs font-mono text-content-muted truncate">
                                    {cp.job_type} · {cp.job_id}
                                  </div>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => void handleResumeCheckpoint(cp)}
                                disabled={resumingJobId !== null || anyRendering}
                                className="vf-btn h-7 px-2.5 text-2xs shrink-0 disabled:opacity-50"
                                data-testid={`audiobook-open-checkpoint-${cp.job_id}`}
                              >
                                {resumingJobId === cp.job_id ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <RotateCcw className="w-3 h-3 text-content-muted" />
                                )}
                                <span>{isCurrent ? 'Reload' : 'Resume'}</span>
                              </button>
                            </div>
                            <div className="h-1.5 rounded-sm bg-surface border border-line overflow-hidden">
                              <div
                                className="h-full bg-brand"
                                style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
                              />
                            </div>
                            <div className="flex items-center justify-between text-2xs font-mono text-content-muted vf-tnum">
                              <span>
                                {cp.completed_chapters}/{cp.total_chapters} chapters
                              </span>
                              <span>{pct}%</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              {!isSimpleMode && (
                <section className="rounded-lg border border-line bg-surface overflow-hidden">
                  <div className="vf-panel-header">
                    <span className="flex items-center gap-2">
                      <Download className="w-3.5 h-3.5 text-content-muted" />
                      Export
                    </span>
                  </div>
                  <div className="p-3.5 space-y-2 text-2xs text-content-secondary">
                    <p>
                      Export bundles the chapters rendered in this session as WAV files plus a{' '}
                      <span className="font-mono text-content">manifest.json</span> (duration +
                      SHA-256 per chapter).
                    </p>
                    {book ? (
                      <div className="font-mono text-content-muted">
                        {renderedCount} WAV{renderedCount === 1 ? '' : 's'} ready in this session
                      </div>
                    ) : (
                      <p className="text-content-muted">Parse a manuscript to begin.</p>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleExportZip()}
                      disabled={!book || renderedCount === 0 || exporting || anyRendering}
                      className="vf-btn h-8 px-3 text-xs w-full disabled:opacity-50"
                    >
                      {exporting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Package className="w-3.5 h-3.5 text-content-muted" />
                      )}
                      <span>Download audiobook ZIP</span>
                    </button>
                  </div>
                </section>
              )}
            </aside>
          </div>
        </div>
      </div>

      <ConsentModal
        open={showEdgeConsent}
        eyebrow="Cloud engine disclosure"
        title="Edge-TTS sends chapter text to Microsoft"
        icon={<Globe className="w-4 h-4" />}
        confirmLabel="I understand, render chapters"
        checkboxLabel="I understand that Edge-TTS sends this manuscript text over the internet to the Microsoft Edge online speech relay and is not an offline or private local engine."
        onClose={() => {
          pendingRenderRef.current = null;
          setShowEdgeConsent(false);
        }}
        onConfirm={handleConfirmEdgeCloud}
        testId="audiobook-edge-tts-cloud-modal"
      >
        <div className="space-y-2.5">
          <p>
            The selected narrator uses the{' '}
            <span className="font-semibold text-content">Microsoft Edge Cloud Relay</span>, not a
            local model. VoxForge sends each chapter&apos;s text to Microsoft&apos;s online neural
            speech service and receives synthesized audio back.
          </p>
          <ul className="rounded-md bg-well border border-line p-2.5 space-y-1.5 text-2xs">
            <li>• Manuscript text leaves this device; do not render confidential or regulated books.</li>
            <li>• Requires an active internet connection and is unavailable offline.</li>
            <li>• Use is subject to Microsoft&apos;s applicable service terms and availability.</li>
            <li>• Choose a local engine such as Piper or Kokoro for offline, private synthesis.</li>
          </ul>
          <p>
            Your acknowledgment is stored locally in this browser so you are not prompted on every
            chapter.
          </p>
        </div>
      </ConsentModal>
    </div>
  );
};
