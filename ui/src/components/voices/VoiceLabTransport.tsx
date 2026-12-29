import React from 'react';
import { CheckCircle2, Loader2, ShieldCheck } from 'lucide-react';
import { Voice } from '../../types';
import { StudioAudioDeck } from '../common/StudioControls';
import { isServerBackedClone } from '../../utils/voiceHelpers';
import { voiceOutputFilename } from '../../utils/voiceToolHelpers';

export interface VoiceLabTransportProps {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  audioUrl: string | null;
  isPlaying: boolean;
  isGenerating: boolean;
  synthElapsedSecs: number;
  selectedVoice: Voice | null | undefined;
  audioPrecision: 16 | 24 | 32;
  cpuOnlyOnCudaGpu: boolean;
  sidecarCpuFallback: boolean;
  neuralRunning: boolean;
  neuralReady: boolean;
  neuralStarting: boolean;
  neuralBackendLabel: string;
  neuralDeviceDetail: string;
  isVerifyingVoice: boolean;
  isScanningSignal: boolean;
  lastSynthesizedBlob: Blob | null;
  activeTakeId: string | null;
  activeSignalTakeId: string | null;
  signalReport: { is_clean?: boolean } | null;
  takesCount: number;
  onPlayingChange: (playing: boolean) => void;
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onLoadedMetadata: (duration: number) => void;
  onVerifyVoice: () => void;
  onCheckAudio: (blob: Blob, takeId: string) => void;
  simpleMode?: boolean;
}

export const VoiceLabTransport: React.FC<VoiceLabTransportProps> = ({
  audioRef,
  audioUrl,
  isPlaying,
  isGenerating,
  synthElapsedSecs,
  selectedVoice,
  audioPrecision,
  cpuOnlyOnCudaGpu,
  sidecarCpuFallback,
  neuralRunning,
  neuralReady,
  neuralStarting,
  neuralBackendLabel,
  neuralDeviceDetail,
  isVerifyingVoice,
  isScanningSignal,
  lastSynthesizedBlob,
  activeTakeId,
  activeSignalTakeId,
  signalReport,
  takesCount,
  onPlayingChange,
  onTimeUpdate,
  onLoadedMetadata,
  onVerifyVoice,
  onCheckAudio,
  simpleMode = false,
}) => {
  const setIsPlaying = onPlayingChange;
  const handleVerifyVoice = onVerifyVoice;
  const handleCheckAudio = onCheckAudio;
  const takes = { length: takesCount };
  return (
      <div className="shrink-0 border-t border-line bg-surface px-3 sm:px-5 py-2 flex flex-wrap items-center justify-between gap-2.5 z-10">
        <div className="flex items-center gap-2 text-2xs font-mono text-content-muted vf-tnum">
          {isGenerating ? (
            <span className="inline-flex items-center gap-2 text-content">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                {simpleMode
                  ? `Creating speech… ${synthElapsedSecs}s`
                  : `Rendering ${selectedVoice?.name} · ${synthElapsedSecs}s${
                      selectedVoice?.engine_id === 'qwen3-tts' && cpuOnlyOnCudaGpu
                        ? sidecarCpuFallback
                          ? ' (CPU fallback)'
                          : ' (CPU)'
                        : ''
                    }`}
              </span>
            </span>
          ) : simpleMode ? (
            <span>
              {selectedVoice?.name}
              {selectedVoice?.engine_id === 'qwen3-tts'
                ? neuralRunning && neuralReady
                  ? ' · Ready'
                  : neuralStarting
                  ? ' · Preparing cloning…'
                  : ' · Cloning not started'
                : ''}
            </span>
          ) : (
            <span>
              {selectedVoice?.name} · {selectedVoice?.sample_rate_hz || 24000} Hz · {audioPrecision}-bit
              {selectedVoice?.engine_id === 'qwen3-tts'
                ? neuralRunning && neuralReady
                  ? ` · ${neuralBackendLabel || 'Neural'} Sidecar${neuralDeviceDetail ? ` (${neuralDeviceDetail})` : ''}`
                  : neuralStarting
                  ? ' · Sidecar loading…'
                  : ' · Sidecar offline (fail-closed)'
                : ''}
            </span>
          )}
        </div>

        <audio
          ref={audioRef}
          src={audioUrl || undefined}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onEnded={() => setIsPlaying(false)}
          onTimeUpdate={(e) => {
            const el = e.currentTarget;
            if (el.duration && el.duration > 0) {
              onTimeUpdate(el.currentTime, el.duration);
            }
          }}
          onLoadedMetadata={(e) => {
            onLoadedMetadata(e.currentTarget.duration);
          }}
          className="hidden"
        />

        {audioUrl ? (
          <div className="basis-full sm:basis-auto flex-1 flex items-center justify-end min-w-0 sm:min-w-[300px]">
            <StudioAudioDeck
              audioElement={audioRef.current}
              src={audioUrl}
              isPlaying={isPlaying}
              compact
              className="flex-1 max-w-2xl"
              downloadName={voiceOutputFilename(selectedVoice?.name)}
              actions={
                simpleMode ? undefined : (
                <>
                  {Boolean(
                    selectedVoice && (isServerBackedClone(selectedVoice) || (selectedVoice as any)?.is_cloned)
                  ) && (
                    <button
                      type="button"
                      onClick={handleVerifyVoice}
                      disabled={isVerifyingVoice}
                      className="vf-btn vf-tint-brand h-7 text-2xs"
                      title="Audit biometric accuracy against reference voice recording"
                    >
                      {isVerifyingVoice ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <CheckCircle2 className="w-3 h-3" />
                      )}
                      <span>{isVerifyingVoice ? 'Auditing…' : 'Audit Match'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      lastSynthesizedBlob &&
                      handleCheckAudio(lastSynthesizedBlob, activeTakeId || 'active')
                    }
                    disabled={!lastSynthesizedBlob || isScanningSignal}
                    className={`vf-btn h-7 text-2xs ${
                      signalReport && activeSignalTakeId === (activeTakeId || 'active')
                        ? signalReport.is_clean
                          ? 'vf-chip-success'
                          : 'vf-tint-danger'
                        : ''
                    }`}
                    title="Run acoustic signal diagnostics (clipping, silence, volume jumps, DC offset)"
                  >
                    {isScanningSignal && activeSignalTakeId === (activeTakeId || 'active') ? (
                      <Loader2 className="w-3 h-3 animate-spin text-content" />
                    ) : (
                      <ShieldCheck className="w-3 h-3" />
                    )}
                    <span>Check Audio</span>
                  </button>
                </>
                )
              }
            />
          </div>
        ) : (
          <div className="text-2xs font-mono text-content-muted hidden sm:block">
            {simpleMode
              ? 'Ready'
              : takes.length > 0
              ? `${takes.length} recorded take${takes.length > 1 ? 's' : ''}`
              : 'Standby · no active take'}
          </div>
        )}
      </div>
  );
};
