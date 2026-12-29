import React, { useEffect, useRef, useState } from 'react';
import {
  Download,
  FileDown,
  FileUp,
  Film,
  Loader2,
  Music2,
  Repeat,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { StudioFader, StudioSwitch } from '../common/StudioControls';
import type { LoudnessTargetLufs } from '../../services/timelineStorage';
import type { VoiceOverState } from '../../store/timelineSlice';

export interface VoiceOverPanelProps {
  state: VoiceOverState;
  videoFile: File | null;
  videoPreviewUrl: string | null;
  currentTimeSec: number;
  isPlaying: boolean;
  ffmpegAvailable: boolean | null;
  isExportingMp4: boolean;
  mp4Progress: { stage: 'uploading' | 'muxing'; percent: number } | null;
  includeSubtitles: boolean;
  isExportingStem: 'vo' | 'bgm' | null;
  hasClips: boolean;
  overrunCount: number;
  onUpdateState: (patch: Partial<VoiceOverState>) => void;
  onPickVideoFile: (file: File) => void;
  onClearVideo: () => void;
  onPickBgmFile: (file: File) => void;
  onClearBgm: () => void;
  onImportSubtitles: (file: File, mode: 'replace' | 'append') => void;
  onExportSubtitles: (format: 'srt' | 'vtt') => void;
  onExportStem: (stem: 'vo' | 'bgm') => void;
  onFitAllOverruns: () => void;
  onToggleIncludeSubtitles: (next: boolean) => void;
  onExportMp4: () => void;
  onCancelExportMp4: () => void;
  onSeekFromVideo: (timeSec: number) => void;
  onClose: () => void;
  simpleMode?: boolean;
}

export const VoiceOverPanel: React.FC<VoiceOverPanelProps> = ({
  state,
  videoFile,
  videoPreviewUrl,
  currentTimeSec,
  isPlaying,
  ffmpegAvailable,
  isExportingMp4,
  mp4Progress,
  includeSubtitles,
  isExportingStem,
  hasClips,
  overrunCount,
  onUpdateState,
  onPickVideoFile,
  onClearVideo,
  onPickBgmFile,
  onClearBgm,
  onImportSubtitles,
  onExportSubtitles,
  onExportStem,
  onFitAllOverruns,
  onToggleIncludeSubtitles,
  onExportMp4,
  onCancelExportMp4,
  onSeekFromVideo,
  onClose,
  simpleMode = false,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const bgmInputRef = useRef<HTMLInputElement | null>(null);
  const subInputRef = useRef<HTMLInputElement | null>(null);
  const syncingRef = useRef(false);
  const [subImportMode, setSubImportMode] = useState<'replace' | 'append'>('replace');

  // Sync playhead position -> <video> preview.
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !videoPreviewUrl) return;
    if (Math.abs(vid.currentTime - currentTimeSec) > 0.25) {
      syncingRef.current = true;
      try {
        vid.currentTime = Math.max(0, Math.min(Number.isFinite(vid.duration) ? vid.duration : currentTimeSec, currentTimeSec));
      } catch {
        // Ignore seeks before metadata is loaded.
      }
      window.setTimeout(() => {
        syncingRef.current = false;
      }, 60);
    }
  }, [currentTimeSec, videoPreviewUrl]);

  // Sync transport play/pause -> <video>.
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !videoPreviewUrl) return;
    if (isPlaying) {
      vid.play().catch(() => {
        // Autoplay policy or missing codec should not break timeline audio.
      });
    } else {
      vid.pause();
    }
  }, [isPlaying, videoPreviewUrl]);

  // Sync original video audio monitor level/mute.
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.muted = state.videoMuted;
    vid.volume = Math.max(0, Math.min(1, state.videoOriginalVolume));
  }, [state.videoMuted, state.videoOriginalVolume, videoPreviewUrl]);

  return (
    <section
      aria-label="Voice-Over studio panel"
      data-testid="voiceover-panel"
      className="border-b border-line bg-ink-900/90 px-3 sm:px-4 py-2.5 shrink-0"
    >
      <div className="flex flex-wrap items-start gap-3">
        {/* Local Video Preview (zero upload until Export MP4) */}
        <div className="w-full sm:w-[228px] shrink-0 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="vf-label inline-flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5 text-brand" />
              <span>Video preview</span>
            </span>
            {videoPreviewUrl && (
              <button
                type="button"
                onClick={onClearVideo}
                className="text-2xs text-content-muted hover:text-danger inline-flex items-center gap-1"
                title="Remove video reference"
              >
                <Trash2 className="w-3 h-3" />
                <span>Clear</span>
              </button>
            )}
          </div>

          {videoPreviewUrl ? (
            <div className="rounded-md overflow-hidden border border-line bg-ink-1000">
              <video
                ref={videoRef}
                src={videoPreviewUrl}
                playsInline
                onSeeked={(e) => {
                  if (!syncingRef.current) {
                    onSeekFromVideo(e.currentTarget.currentTime);
                  }
                }}
                className="w-full h-[116px] object-contain bg-black"
              />
              <div className="px-2 py-1 flex items-center justify-between gap-2 text-2xs text-content-muted bg-surface border-t border-line">
                <span className="truncate font-mono" title={videoFile?.name}>
                  {videoFile?.name || 'Local video'}
                </span>
                <button
                  type="button"
                  onClick={() => onUpdateState({ videoMuted: !state.videoMuted })}
                  aria-label={state.videoMuted ? 'Unmute video audio' : 'Mute video audio'}
                  className="text-content-secondary hover:text-content shrink-0"
                >
                  {state.videoMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => videoInputRef.current?.click()}
              className="w-full h-[88px] rounded-md border border-dashed border-line-strong bg-surface hover:border-brand hover:bg-elevated/40 flex flex-col items-center justify-center gap-1 text-2xs text-content-secondary transition-colors"
            >
              <Film className="w-4 h-4 text-content-muted" />
              <span>Load local video (.mp4/.mov/.webm)</span>
              <span className="text-content-muted">Synced locally · session-only preview</span>
            </button>
          )}

          <input
            ref={videoInputRef}
            type="file"
            accept="video/*,.mp4,.mov,.mkv,.webm,.m4v,.avi"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onPickVideoFile(f);
              e.target.value = '';
            }}
          />
        </div>

        {/* Middle: Captions (SRT/VTT) + Music Bed + Auto-Ducking */}
        <div className="flex-1 min-w-[260px] grid grid-cols-1 lg:grid-cols-2 gap-3">
          {/* Music bed & auto-ducking */}
          <div className="p-2.5 rounded-md border border-line bg-surface space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-content inline-flex items-center gap-1.5">
                <Music2 className="w-3.5 h-3.5 text-brand" />
                <span>Music / audio bed</span>
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => bgmInputRef.current?.click()}
                  className="vf-btn h-6 px-2 text-2xs"
                >
                  <FileUp className="w-3 h-3" />
                  <span>{state.bgmFileName ? 'Replace' : 'Import'}</span>
                </button>
                {state.bgmFileName && (
                  <>
                    <button
                      type="button"
                      onClick={() => onUpdateState({ bgmMuted: !state.bgmMuted })}
                      aria-label={state.bgmMuted ? 'Unmute music bed' : 'Mute music bed'}
                      className="vf-icon-btn w-6 h-6"
                    >
                      {state.bgmMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={onClearBgm}
                      aria-label="Remove music bed"
                      className="vf-icon-btn w-6 h-6 hover:text-danger"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </>
                )}
              </div>
            </div>

            {state.bgmFileName ? (
              <div className="text-2xs font-mono text-content-muted truncate" title={state.bgmFileName}>
                Saved bed: <span className="text-content-secondary">{state.bgmFileName}</span>
              </div>
            ) : (
              <p className="text-2xs text-content-muted">
                Optional WAV/MP3/M4A/OGG bed mixed into master WAV with smooth ducking under speech.
              </p>
            )}

            <div className={`grid grid-cols-1 ${simpleMode ? '' : 'sm:grid-cols-2'} gap-2.5 pt-1`}>
              <StudioFader
                label="Bed volume"
                min={0}
                max={1}
                step={0.05}
                defaultValue={0.3}
                value={state.bgmVolume}
                onChange={(v) => onUpdateState({ bgmVolume: v })}
                valueDisplay={`${Math.round(state.bgmVolume * 100)}%`}
                compact
              />
              {!simpleMode && (
                <>
                  <StudioFader
                    label="Duck depth"
                    min={-24}
                    max={-3}
                    step={1}
                    defaultValue={-12}
                    value={state.duckDb}
                    onChange={(v) => onUpdateState({ duckDb: v })}
                    valueDisplay={`${state.duckDb} dB`}
                    compact
                  />
                  <StudioFader
                    label="Fade in"
                    min={0}
                    max={5}
                    step={0.1}
                    defaultValue={0.4}
                    value={state.bgmFadeInSec}
                    onChange={(v) => onUpdateState({ bgmFadeInSec: Math.round(v * 10) / 10 })}
                    valueDisplay={`${state.bgmFadeInSec.toFixed(1)}s`}
                    compact
                  />
                  <StudioFader
                    label="Fade out"
                    min={0}
                    max={5}
                    step={0.1}
                    defaultValue={1.0}
                    value={state.bgmFadeOutSec}
                    onChange={(v) => onUpdateState({ bgmFadeOutSec: Math.round(v * 10) / 10 })}
                    valueDisplay={`${state.bgmFadeOutSec.toFixed(1)}s`}
                    compact
                  />
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex flex-wrap items-center gap-3">
                <StudioSwitch
                  size="sm"
                  checked={state.duckingEnabled}
                  onChange={(checked) => onUpdateState({ duckingEnabled: checked })}
                  label={simpleMode ? 'Lower music under speech' : 'Auto-duck'}
                />
                {!simpleMode && (
                  <button
                    type="button"
                    onClick={() => onUpdateState({ bgmLoop: !state.bgmLoop })}
                    aria-pressed={state.bgmLoop}
                    className={`vf-btn h-6 px-2 text-2xs ${state.bgmLoop ? 'border-brand/60 text-brand' : 'text-content-muted'}`}
                    title="Repeat music bed across full timeline"
                  >
                    <Repeat className="w-3 h-3" />
                    <span>Loop</span>
                  </button>
                )}
              </div>
              {videoPreviewUrl && (
                <div className="w-32">
                  <StudioFader
                    label="Orig. audio"
                    min={0}
                    max={1}
                    step={0.05}
                    defaultValue={0.35}
                    value={state.videoOriginalVolume}
                    onChange={(v) => onUpdateState({ videoOriginalVolume: v })}
                    valueDisplay={`${Math.round(state.videoOriginalVolume * 100)}%`}
                    compact
                  />
                </div>
              )}
            </div>

            <input
              ref={bgmInputRef}
              type="file"
              accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onPickBgmFile(f);
                e.target.value = '';
              }}
            />
          </div>

          {/* Captions (SRT/VTT) & MP4 Export */}
          <div className="p-2.5 rounded-md border border-line bg-surface flex flex-col justify-between gap-2">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-content">Captions &amp; MP4 Export</span>
                {overrunCount > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="vf-chip vf-chip-amber font-mono text-2xs">
                      {overrunCount} overrun{overrunCount === 1 ? '' : 's'}
                    </span>
                    <button
                      type="button"
                      onClick={onFitAllOverruns}
                      className="vf-btn h-5 px-2 text-2xs border-warning/60 text-warning hover:bg-warning/15"
                      title="Locally time-stretch all overrun cues (pitch preserved, zero re-synth for cached clips)"
                    >
                      Fit all
                    </button>
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {!simpleMode && (
                    <div className="vf-segment h-7" role="radiogroup" aria-label="Subtitle import mode">
                      <button
                        type="button"
                        onClick={() => setSubImportMode('replace')}
                        className={`vf-segment-item h-6 px-2 text-2xs ${
                          subImportMode === 'replace' ? 'is-active' : ''
                        }`}
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        onClick={() => setSubImportMode('append')}
                        className={`vf-segment-item h-6 px-2 text-2xs ${
                          subImportMode === 'append' ? 'is-active' : ''
                        }`}
                      >
                        Append
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => subInputRef.current?.click()}
                    className="vf-btn h-7 px-2.5 text-2xs"
                    title="Import timed SRT or WebVTT captions into timeline clips"
                  >
                    <FileUp className="w-3 h-3" />
                    <span>{simpleMode ? 'Import captions' : 'Import SRT/VTT'}</span>
                  </button>
                </div>
                {!simpleMode && (
                  <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onExportSubtitles('srt')}
                    disabled={!hasClips}
                    className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-40"
                  >
                    <FileDown className="w-3 h-3" />
                    <span>Export SRT</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onExportSubtitles('vtt')}
                    disabled={!hasClips}
                    className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-40"
                  >
                    <FileDown className="w-3 h-3" />
                    <span>Export VTT</span>
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onExportStem('vo')}
                    disabled={!hasClips || isExportingStem !== null}
                    className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-40"
                    title="Export dry dialogue-only stereo WAV stem"
                  >
                    {isExportingStem === 'vo' ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Download className="w-3 h-3" />
                    )}
                    <span>VO WAV</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onExportStem('bgm')}
                    disabled={!state.bgmFileName || isExportingStem !== null}
                    className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-40"
                    title="Export ducked music-bed-only stereo WAV stem"
                  >
                    {isExportingStem === 'bgm' ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Download className="w-3 h-3" />
                    )}
                    <span>Bed WAV</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span className="text-2xs text-content-muted">Loudness</span>
                  <div className="vf-segment h-6" role="radiogroup" aria-label="Target loudness">
                    {(
                      [
                        { label: 'Off', value: null },
                        { label: '-14', value: -14 },
                        { label: '-16', value: -16 },
                        { label: '-23', value: -23 },
                      ] as Array<{ label: string; value: LoudnessTargetLufs }>
                    ).map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => onUpdateState({ targetLufs: opt.value })}
                        className={`vf-segment-item h-5 px-2 text-2xs font-mono ${
                          state.targetLufs === opt.value ? 'is-active' : ''
                        }`}
                        title={
                          opt.value === null
                            ? 'Raw mix level'
                            : opt.value === -14
                            ? '-14 LUFS (YouTube / Web)'
                            : opt.value === -16
                            ? '-16 LUFS (Podcast / Mobile)'
                            : '-23 LUFS (Broadcast EBU R128)'
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                  </>
                )}
              </div>
              <input
                ref={subInputRef}
                type="file"
                accept=".srt,.vtt,text/vtt"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onImportSubtitles(f, subImportMode);
                  e.target.value = '';
                }}
              />
            </div>

            <div className="pt-2 border-t border-line flex flex-wrap items-center justify-between gap-2">
              {!simpleMode ? (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="vf-segment h-7" role="radiogroup" aria-label="MP4 audio export mode">
                    <button
                      type="button"
                      onClick={() => onUpdateState({ exportMode: 'mix' })}
                      className={`vf-segment-item h-6 px-2 text-2xs ${
                        state.exportMode === 'mix' ? 'is-active' : ''
                      }`}
                    >
                      Mix orig.
                    </button>
                    <button
                      type="button"
                      onClick={() => onUpdateState({ exportMode: 'replace' })}
                      className={`vf-segment-item h-6 px-2 text-2xs ${
                        state.exportMode === 'replace' ? 'is-active' : ''
                      }`}
                    >
                      Replace
                    </button>
                  </div>
                  <StudioSwitch
                    size="sm"
                    checked={includeSubtitles}
                    onChange={onToggleIncludeSubtitles}
                    label="Softsub"
                  />
                </div>
              ) : (
                <span className="text-2xs text-content-muted">Load a video to export MP4</span>
              )}

              <div className="flex items-center gap-1.5">
                {isExportingMp4 && (
                  <button
                    type="button"
                    onClick={onCancelExportMp4}
                    className="vf-btn h-7 px-2.5 text-2xs text-danger border-danger/50 hover:bg-danger/10"
                    title="Cancel MP4 upload/export"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  disabled={!videoFile || !hasClips || isExportingMp4 || ffmpegAvailable === false}
                  onClick={onExportMp4}
                  className="vf-btn vf-btn-primary h-7 px-3 text-2xs disabled:opacity-40"
                  title={
                    ffmpegAvailable === false
                      ? 'Install FFmpeg to enable MP4 export'
                      : !videoFile
                      ? 'Load a local video file first'
                      : 'Render master audio and mux into MP4 (optional softsub track)'
                  }
                >
                  {isExportingMp4 ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin" />
                      <span>
                        {mp4Progress?.stage === 'muxing'
                          ? 'Muxing…'
                          : mp4Progress
                          ? `Uploading ${mp4Progress.percent}%`
                          : 'Exporting…'}
                      </span>
                    </>
                  ) : (
                    <>
                      <Download className="w-3 h-3" />
                      <span>Export MP4</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {ffmpegAvailable === false && (
              <p className="text-2xs text-content-muted">
                FFmpeg not found — WAV mix, ducking, video preview, and SRT/VTT work offline; install FFmpeg for MP4 export.
              </p>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Hide Voice-Over panel"
          className="vf-icon-btn w-7 h-7 shrink-0"
          title="Hide Voice-Over panel"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </section>
  );
};
