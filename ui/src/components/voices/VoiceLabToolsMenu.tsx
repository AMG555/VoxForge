import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  onExportPersona: (voiceId: string, voiceName?: string) => void;
  onBakeVoxPack: (voiceId: string, voiceName?: string) => void;
  isBakingVoxPack: boolean;
  onRefineVoice: () => void;
  onOpenTips: () => void;
  onStartSidecar: () => void;
}

interface ToolsMenuPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

const MENU_WIDTH = 224;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;

function computeToolsMenuPosition(trigger: HTMLElement | null): ToolsMenuPosition {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const width = Math.min(MENU_WIDTH, Math.max(180, vw - VIEWPORT_MARGIN * 2));
  const rect = trigger?.getBoundingClientRect();
  const anchorRight = rect ? rect.right : vw - VIEWPORT_MARGIN;
  const anchorBottom = rect ? rect.bottom : 44;
  const anchorTop = rect ? rect.top : 44;
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, anchorRight - width),
    Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN)
  );
  const spaceBelow = vh - anchorBottom - ANCHOR_GAP - VIEWPORT_MARGIN;
  const spaceAbove = anchorTop - ANCHOR_GAP - VIEWPORT_MARGIN;
  const placeAbove = spaceBelow < 300 && spaceAbove > spaceBelow;
  if (placeAbove) {
    return {
      bottom: Math.max(VIEWPORT_MARGIN, vh - anchorTop + ANCHOR_GAP),
      left,
      width,
      maxHeight: Math.max(160, Math.min(420, spaceAbove)),
    };
  }
  return {
    top: Math.max(VIEWPORT_MARGIN, anchorBottom + ANCHOR_GAP),
    left,
    width,
    maxHeight: Math.max(160, Math.min(420, spaceBelow)),
  };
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
  onBakeVoxPack,
  isBakingVoxPack,
  onRefineVoice,
  onOpenTips,
  onStartSidecar,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<ToolsMenuPosition | null>(null);

  const updatePosition = useCallback(() => {
    setMenuPos(computeToolsMenuPosition(toolsMenuRef.current));
  }, [toolsMenuRef]);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      const insideTrigger = toolsMenuRef.current?.contains(target) ?? false;
      const insideMenu = menuRef.current?.contains(target) ?? false;
      if (!insideTrigger && !insideMenu) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, toolsMenuRef]);

  return (
    <div className="relative" ref={toolsMenuRef}>
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls="voice-lab-tools-menu"
        className="vf-btn h-8"
      >
        <span>Tools</span>
        <ChevronDown className="w-3.5 h-3.5 text-content-muted" />
      </button>
      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            id="voice-lab-tools-menu"
            role="menu"
            aria-label="Voice Lab tools"
            style={{
              position: 'fixed',
              top: menuPos.top,
              bottom: menuPos.bottom,
              left: menuPos.left,
              width: menuPos.width,
              maxHeight: menuPos.maxHeight,
            }}
            className="z-[100] overflow-y-auto overflow-x-hidden overscroll-contain vf-scroll rounded-md bg-surface border border-line-strong shadow-elev2 p-1.5 space-y-0.5"
          >
            <button
              type="button"
              role="menuitem"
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
              role="menuitem"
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
              role="menuitem"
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
              role="menuitem"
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
                role="menuitem"
                onClick={() => {
                  onExportPersona(selectedVoice.id, selectedVoice.name);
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
                role="menuitem"
                disabled={isBakingVoxPack}
                title="Bakes a Pocket TTS Multilingual .voxpack for CPU reuse (one bake per voice). Pocket clone quality only, not OmniVoice parity; Malayalam is weaker. GPU baking and cross-host reuse are not yet measured."
                onClick={() => {
                  onBakeVoxPack(selectedVoice.id, selectedVoice.name);
                  onClose();
                }}
                className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left disabled:opacity-50 disabled:cursor-wait"
              >
                <FileArchive className="w-3.5 h-3.5 text-content-muted" />
                <span>{isBakingVoxPack ? 'Baking .voxpack…' : 'Bake .voxpack (Pocket CPU)'}</span>
              </button>
            )}
            {selectedVoice && isCustomVoice(selectedVoice) && (
              <button
                type="button"
                role="menuitem"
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
              role="menuitem"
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
                role="menuitem"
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
          </div>,
          document.body
        )}
    </div>
  );
};
