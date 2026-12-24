import React from 'react';
import {
  BookA,
  BookOpen,
  ChevronDown,
  Download,
  FileArchive,
  FileUp,
  Play,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type { Voice } from '../../types';
import { isCustomVoice } from '../../utils/voiceHelpers';

export interface VoiceLabToolsMenuProps {
  open: boolean;
  toolsMenuRef: React.RefObject<HTMLDivElement | null>;
  selectedVoice?: Voice;
  isRefining: boolean;
  showStartSidecar: boolean;
  sidecarStarting: boolean;
  runtimeActionBusy: string | null;
  onToggleOpen: () => void;
  onClose: () => void;
  onOpenPronunciation: () => void;
  onOpenManuscript: () => void;
  onOpenBatch: () => void;
  onUploadPreset: () => void;
  onExportPersona: (voiceId: string) => void;
  onRefineVoice: () => void;
  onOpenTips: () => void;
  onStartSidecar: () => void;
}

export const VoiceLabToolsMenu: React.FC<VoiceLabToolsMenuProps> = ({
  open,
  toolsMenuRef,
  selectedVoice,
  isRefining,
  showStartSidecar,
  sidecarStarting,
  runtimeActionBusy,
  onToggleOpen,
  onClose,
  onOpenPronunciation,
  onOpenManuscript,
  onOpenBatch,
  onUploadPreset,
  onExportPersona,
  onRefineVoice,
  onOpenTips,
  onStartSidecar,
}) => (
  <div className="relative" ref={toolsMenuRef}>
    <button
      type="button"
      onClick={onToggleOpen}
      aria-expanded={open}
      aria-haspopup="menu"
      className="vf-btn h-8"
    >
      <span>Tools</span>
      <ChevronDown className="w-3.5 h-3.5 text-content-muted" />
    </button>
    {open && (
      <div
        role="menu"
        className="absolute right-0 mt-1.5 w-56 rounded-md bg-surface border border-line-strong shadow-elev2 p-1.5 space-y-0.5 z-50"
      >
        <button
          type="button"
          onClick={() => {
            onOpenPronunciation();
            onClose();
          }}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
        >
          <BookA className="w-3.5 h-3.5 text-content" />
          <span>Pronunciation Lexicon</span>
        </button>
        <button
          type="button"
          onClick={() => {
            onOpenManuscript();
            onClose();
          }}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
        >
          <BookOpen className="w-3.5 h-3.5 text-content-muted" />
          <span>Audiobook Manuscript</span>
        </button>
        <button
          type="button"
          onClick={() => {
            onOpenBatch();
            onClose();
          }}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
        >
          <FileArchive className="w-3.5 h-3.5 text-content-muted" />
          <span>Batch Render (ZIP + SRT)</span>
        </button>
        <button
          type="button"
          onClick={() => {
            onUploadPreset();
            onClose();
          }}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
        >
          <Upload className="w-3.5 h-3.5 text-content-muted" />
          <span>Upload Preset</span>
        </button>
        {selectedVoice && isCustomVoice(selectedVoice) && (
          <button
            type="button"
            onClick={() => {
              onExportPersona(selectedVoice.id);
              onClose();
            }}
            className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
          >
            <Download className="w-3.5 h-3.5 text-content-muted" />
            <span>Export .voxpersona</span>
          </button>
        )}
        {selectedVoice && isCustomVoice(selectedVoice) && (
          <button
            type="button"
            onClick={() => {
              onRefineVoice();
              onClose();
            }}
            disabled={isRefining}
            className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content hover:bg-elevated text-left"
          >
            <FileUp className="w-3.5 h-3.5" />
            <span>{isRefining ? 'Refining Voice…' : 'Refine Clone Sample'}</span>
          </button>
        )}
        <div className="my-1 border-t border-line" />
        <button
          type="button"
          onClick={() => {
            onOpenTips();
            onClose();
          }}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
        >
          <ShieldCheck className="w-3.5 h-3.5 text-content-secondary" />
          <span>Voice Quality Tips</span>
        </button>
        {showStartSidecar && (
          <button
            type="button"
            disabled={runtimeActionBusy !== null}
            onClick={() => {
              onStartSidecar();
              onClose();
            }}
            className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{sidecarStarting ? 'Starting Sidecar…' : 'Start Neural Sidecar (:9000)'}</span>
          </button>
        )}
      </div>
    )}
  </div>
);
