import React, { useMemo } from 'react';
import {
  Activity,
  Download,
  FileUp,
  FolderDown,
  Globe,
  Play,
  Plus,
  Radio,
  Save,
  Sliders,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { StudioMasteringConfig } from '../../services/audioProcessor';
import { MULTILINGUAL_SLANG_PRESETS, SlangPreset } from '../../services/slangPresets';
import { CustomVoicePreset } from '../../services/presetService';
import { StudioFader, StudioSelect, StudioSelectOption, StudioSwitch } from '../common/StudioControls';

interface VoiceMasteringRackProps {
  activeTab: 'mastering' | 'slang' | 'presets';
  onTabChange: (tab: 'mastering' | 'slang' | 'presets') => void;
  studioConfig: StudioMasteringConfig;
  onConfigChange: React.Dispatch<React.SetStateAction<StudioMasteringConfig>>;
  onApplyPreset: (preset: 'intimate' | 'podcast' | 'radio' | 'audiophile' | 'flat') => void;
  onSetInstruct: (val: string) => void;
  humanizeCadence: boolean;
  onHumanizeCadenceChange: (val: boolean) => void;
  selectedSlangId: string | null;
  onApplySlangPreset: (preset: SlangPreset) => void;
  customPresets: CustomVoicePreset[];
  activePresetId: string | null;
  isDraggingPreset: boolean;
  onDraggingPresetChange: (v: boolean) => void;
  onPresetDrop: (e: React.DragEvent) => void;
  onOpenPresetBrowser: () => void;
  newPresetName: string;
  onNewPresetNameChange: (v: string) => void;
  onSavePreset: () => void;
  onApplyCustomPreset: (p: CustomVoicePreset) => void;
  onExportPreset: (p: CustomVoicePreset, e: React.MouseEvent) => void;
  onDeletePreset: (id: string, e: React.MouseEvent) => void;
}

const ROOM_OPTIONS: StudioSelectOption<'dry' | 'booth' | 'podcast' | 'broadcast' | 'hall'>[] = [
  { value: 'dry', label: 'Dry Booth (Anechoic)' },
  { value: 'booth', label: 'Vocal Booth (Short)' },
  { value: 'podcast', label: 'Podcast Studio' },
  { value: 'broadcast', label: 'Live Broadcast Room' },
  { value: 'hall', label: 'Scoring Hall (Lush)' },
];

/**
 * Compute normalized SVG path for the 4-stage voice mastering curve:
 * Band 1: 80Hz High-Pass Filter | Band 2: Low Shelf 120Hz | Band 3: Mid Peak 1.2kHz | Band 4: High Shelf 10kHz
 */
function computeEqCurvePath(
  hpf: boolean,
  lowDb: number,
  midDb: number,
  highDb: number,
  width = 360,
  height = 56
): string {
  const pts: string[] = [];
  const midY = height * 0.54;
  const scaleY = 1.65;
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const xNorm = i / steps;
    // Log-frequency 40Hz .. 16kHz
    const freq = 40 * Math.pow(400, xNorm);
    let db = 0;
    if (hpf && freq < 110) {
      db -= Math.min(14, ((110 - freq) / 70) * 14);
    }
    const lowWeight = 1 / (1 + Math.pow(freq / 220, 2));
    db += lowDb * lowWeight;
    const midDist = Math.log10(freq / 1200);
    const midWeight = Math.exp(-(midDist * midDist) / 0.14);
    db += midDb * midWeight;
    const highWeight = 1 / (1 + Math.pow(4800 / freq, 2));
    db += highDb * highWeight;

    const x = (xNorm * width).toFixed(1);
    const y = Math.min(height - 3, Math.max(3, midY - db * scaleY)).toFixed(1);
    pts.push(`${i === 0 ? 'M' : 'L'}${x},${y}`);
  }
  return pts.join(' ');
}

export const VoiceMasteringRack: React.FC<VoiceMasteringRackProps> = ({
  activeTab,
  onTabChange,
  studioConfig,
  onConfigChange,
  onApplyPreset,
  onSetInstruct,
  humanizeCadence,
  onHumanizeCadenceChange,
  selectedSlangId,
  onApplySlangPreset,
  customPresets,
  activePresetId,
  isDraggingPreset,
  onDraggingPresetChange,
  onPresetDrop,
  onOpenPresetBrowser,
  newPresetName,
  onNewPresetNameChange,
  onSavePreset,
  onApplyCustomPreset,
  onExportPreset,
  onDeletePreset,
}) => {
  const eqPath = useMemo(
    () =>
      computeEqCurvePath(
        studioConfig.highPassRumbleCut,
        studioConfig.lowWarmthGainDb,
        studioConfig.midPresenceGainDb,
        studioConfig.highAirGainDb
      ),
    [
      studioConfig.highPassRumbleCut,
      studioConfig.lowWarmthGainDb,
      studioConfig.midPresenceGainDb,
      studioConfig.highAirGainDb,
    ]
  );

  return (
    <section
      aria-label="Pro Studio Mastering Rack"
      className="rounded-md bg-ink-900 border border-line overflow-hidden"
    >
      <div className="bg-surface border-b border-line px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="p-1.5 rounded bg-elevated border border-line text-content-muted shrink-0">
            <Radio className="w-3.5 h-3.5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold text-content truncate">Mastering Rack</h3>
              <span className="vf-chip font-mono">DSP 24kHz</span>
            </div>
            <p className="text-2xs text-content-muted truncate">
              Harmonics, 4-band parametric EQ, acoustic room, and cadence humanizer
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="vf-segment" role="tablist" aria-label="Studio processing">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'mastering'}
              onClick={() => onTabChange('mastering')}
              className={`vf-segment-item ${activeTab === 'mastering' ? 'is-active' : ''}`}
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>Warmth &amp; EQ</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'slang'}
              onClick={() => onTabChange('slang')}
              className={`vf-segment-item ${activeTab === 'slang' ? 'is-active' : ''}`}
            >
              <Globe className="w-3 h-3" />
              <span>Slang ({MULTILINGUAL_SLANG_PRESETS.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'presets'}
              onClick={() => onTabChange('presets')}
              className={`vf-segment-item ${activeTab === 'presets' ? 'is-active' : ''}`}
            >
              <FolderDown className="w-3 h-3" />
              <span>Presets ({customPresets.length})</span>
            </button>
          </div>

          <div className="px-2.5 h-7 rounded-md bg-well border border-line flex items-center">
            <StudioSwitch
              size="sm"
              checked={studioConfig.enabled}
              onChange={(checked) => onConfigChange((p) => ({ ...p, enabled: checked }))}
              label={studioConfig.enabled ? 'DSP Active' : 'Bypass'}
            />
          </div>
        </div>
      </div>

      {activeTab === 'mastering' && (
        <div className={`p-4 space-y-4 ${studioConfig.enabled ? '' : 'opacity-60'}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 bg-surface px-3 py-2 rounded-md border border-line">
            <span className="text-2xs font-medium text-content-secondary flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-content-muted" />
              <span>Master Presets</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onApplyPreset('intimate');
                  onSetInstruct('intimate close-mic narration with warm chest clarity');
                }}
                className="vf-btn h-6 px-2 text-2xs"
                title="+3.5 dB low warmth, -1.5 dB harshness dip, -4.5 dB close-mic air"
              >
                Close-Mic Intimate
              </button>
              <button type="button" onClick={() => onApplyPreset('podcast')} className="vf-btn h-6 px-2 text-2xs">
                Warm Podcast
              </button>
              <button type="button" onClick={() => onApplyPreset('radio')} className="vf-btn h-6 px-2 text-2xs">
                Broadcast DJ
              </button>
              <button type="button" onClick={() => onApplyPreset('audiophile')} className="vf-btn h-6 px-2 text-2xs">
                Audiophile Crisp
              </button>
              <button type="button" onClick={() => onApplyPreset('flat')} className="vf-btn vf-btn-quiet h-6 px-2 text-2xs">
                Reset Flat
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 2xl:grid-cols-4 gap-3">
            <div className="bg-surface p-3 rounded-md border border-line space-y-2">
              <StudioFader
                label="Tube Warmth"
                min={0}
                max={100}
                step={1}
                defaultValue={35}
                value={studioConfig.tubeDrive}
                valueDisplay={`${studioConfig.tubeDrive}%`}
                onChange={(val) => onConfigChange((p) => ({ ...p, tubeDrive: val }))}
              />
              <p className="text-2xs text-content-muted leading-tight">
                2nd/3rd harmonics &amp; tape drive saturation
              </p>
            </div>

            <div className="bg-surface p-3 rounded-md border border-line space-y-2">
              <StudioFader
                label="De-Esser (6.5kHz)"
                min={0}
                max={100}
                step={1}
                defaultValue={35}
                value={studioConfig.deEsserStrength}
                valueDisplay={`${studioConfig.deEsserStrength}%`}
                onChange={(val) => onConfigChange((p) => ({ ...p, deEsserStrength: val }))}
              />
              <p className="text-2xs text-content-muted leading-tight">
                Tames sibilance &amp; sharp fricatives
              </p>
            </div>

            <div className="bg-surface p-3 rounded-md border border-line space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-content-secondary">Acoustic Room</span>
                <span className="text-2xs font-mono text-brand vf-tnum">{studioConfig.reverbMix}%</span>
              </div>
              <StudioSelect
                aria-label="Acoustic room space"
                value={studioConfig.roomReverb}
                onChange={(val) => onConfigChange((p) => ({ ...p, roomReverb: val }))}
                options={ROOM_OPTIONS}
                searchable={false}
                size="sm"
              />
              <StudioFader
                aria-label="Room reverb wet mix"
                min={0}
                max={40}
                step={1}
                defaultValue={10}
                value={studioConfig.reverbMix}
                compact
                onChange={(val) => onConfigChange((p) => ({ ...p, reverbMix: val }))}
              />
            </div>

            <div className="bg-surface p-3 rounded-md border border-line space-y-2">
              <StudioFader
                label="Limiter Ratio"
                min={1}
                max={8}
                step={0.5}
                defaultValue={3}
                value={studioConfig.compressorRatio}
                valueDisplay={`${studioConfig.compressorRatio}:1`}
                onChange={(val) => onConfigChange((p) => ({ ...p, compressorRatio: val }))}
              />
              <StudioFader
                label="Makeup Gain"
                min={-3}
                max={9}
                step={0.5}
                defaultValue={1.5}
                value={studioConfig.makeupGainDb}
                valueDisplay={`${studioConfig.makeupGainDb > 0 ? '+' : ''}${studioConfig.makeupGainDb} dB`}
                compact
                onChange={(val) => onConfigChange((p) => ({ ...p, makeupGainDb: val }))}
              />
            </div>
          </div>

          <div className="bg-surface p-3.5 rounded-md border border-line space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-content flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-brand" />
                <span>4-Band Parametric Mastering Equalizer</span>
              </span>
              <StudioSwitch
                size="sm"
                checked={studioConfig.highPassRumbleCut}
                onChange={(val) => onConfigChange((p) => ({ ...p, highPassRumbleCut: val }))}
                label="80Hz High-Pass Cut"
              />
            </div>

            {/* Live Frequency Response Curve */}
            <div className="bg-well border border-line rounded p-2">
              <svg
                viewBox="0 0 360 56"
                preserveAspectRatio="none"
                className="w-full h-14 block"
                aria-label="EQ frequency curve"
              >
                <line x1="0" y1="30.2" x2="360" y2="30.2" stroke="var(--vf-line)" strokeWidth="1" />
                <line x1="90" y1="0" x2="90" y2="56" stroke="var(--vf-line)" strokeWidth="1" strokeDasharray="2 3" />
                <line x1="180" y1="0" x2="180" y2="56" stroke="var(--vf-line)" strokeWidth="1" strokeDasharray="2 3" />
                <line x1="270" y1="0" x2="270" y2="56" stroke="var(--vf-line)" strokeWidth="1" strokeDasharray="2 3" />
                <path
                  d={eqPath}
                  fill="none"
                  stroke="var(--vf-amber)"
                  strokeWidth="1.75"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              <div className="flex justify-between text-2xs font-mono text-content-muted px-1 mt-0.5 vf-tnum">
                <span>80 Hz HPF</span>
                <span>120 Hz</span>
                <span>1.2 kHz</span>
                <span>10 kHz</span>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <StudioFader
                label="Low Warmth (120Hz)"
                min={-6}
                max={10}
                step={0.5}
                defaultValue={0}
                value={studioConfig.lowWarmthGainDb}
                valueDisplay={`${studioConfig.lowWarmthGainDb > 0 ? '+' : ''}${studioConfig.lowWarmthGainDb} dB`}
                onChange={(val) => onConfigChange((p) => ({ ...p, lowWarmthGainDb: val }))}
              />
              <StudioFader
                label="Mid Presence (1.2kHz)"
                min={-6}
                max={10}
                step={0.5}
                defaultValue={0}
                value={studioConfig.midPresenceGainDb}
                valueDisplay={`${studioConfig.midPresenceGainDb > 0 ? '+' : ''}${studioConfig.midPresenceGainDb} dB`}
                onChange={(val) => onConfigChange((p) => ({ ...p, midPresenceGainDb: val }))}
              />
              <StudioFader
                label="High Air (10kHz)"
                min={-6}
                max={10}
                step={0.5}
                defaultValue={0}
                value={studioConfig.highAirGainDb}
                valueDisplay={`${studioConfig.highAirGainDb > 0 ? '+' : ''}${studioConfig.highAirGainDb} dB`}
                onChange={(val) => onConfigChange((p) => ({ ...p, highAirGainDb: val }))}
              />
            </div>
          </div>
        </div>
      )}

      {activeTab === 'slang' && (
        <div className="p-4 space-y-3">
          <div className="flex items-start justify-between gap-3 bg-surface p-3 rounded-md border border-line">
            <StudioSwitch
              checked={humanizeCadence}
              onChange={onHumanizeCadenceChange}
              label="Conversational Cadence & Micro-Pause Humanizer"
              description="Inserts natural breath cadence and clause phrasing pauses."
            />
            <span className="vf-chip shrink-0">Prosody</span>
          </div>

          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-content-secondary">Regional Slang &amp; Dialect Presets</span>
            <span className="text-2xs font-mono text-content-muted">{MULTILINGUAL_SLANG_PRESETS.length} dialects</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-64 overflow-y-auto vf-scroll pr-1">
            {MULTILINGUAL_SLANG_PRESETS.map((preset) => {
              const isSelected = selectedSlangId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onApplySlangPreset(preset)}
                  className={`p-3 rounded-md border text-left transition-colors ${
                    isSelected
                      ? 'bg-elevated border-brand'
                      : 'bg-surface border-line hover:border-line-strong hover:bg-surface-2'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="text-xs font-semibold text-content truncate">{preset.dialect}</span>
                    <span className="vf-chip font-mono">{preset.langCode}</span>
                  </div>
                  <p className="text-2xs text-content-secondary line-clamp-2 italic mb-1.5">
                    &ldquo;{preset.sampleText}&rdquo;
                  </p>
                  <div className="flex items-center justify-between text-2xs font-mono text-content-muted vf-tnum">
                    <span>{preset.cadenceHints}</span>
                    <span className="text-content">
                      {preset.speed}x · {preset.pitch > 0 ? `+${preset.pitch}` : preset.pitch}st
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {activeTab === 'presets' && (
        <div className="p-4 space-y-3">
          <button
            type="button"
            onDragOver={(e) => {
              e.preventDefault();
              onDraggingPresetChange(true);
            }}
            onDragLeave={() => onDraggingPresetChange(false)}
            onDrop={onPresetDrop}
            onClick={onOpenPresetBrowser}
            className={`w-full p-5 rounded-md border border-dashed text-center transition-colors ${
              isDraggingPreset
                ? 'border-brand bg-elevated'
                : 'border-line-strong bg-surface hover:border-content-muted hover:bg-elevated/40'
            }`}
          >
            <div className="flex flex-col items-center gap-1.5">
              <FileUp className="w-5 h-5 text-content-secondary" />
              <div className="text-xs font-medium text-content">
                Drop custom preset (.json / .voxpreset) or click to browse
              </div>
              <span className="text-2xs text-content-muted">
                Imports voice profile, speed, pitch, warmth, EQ &amp; acoustic settings
              </span>
            </div>
          </button>

          <div className="bg-surface p-3 rounded-md border border-line flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-content flex items-center gap-1.5">
              <Save className="w-3.5 h-3.5 text-content-muted" />
              <span>Save Current Setup</span>
            </span>
            <div className="flex-1 flex items-center gap-2 min-w-[220px]">
              <input
                type="text"
                aria-label="New preset name"
                value={newPresetName}
                onChange={(e) => onNewPresetNameChange(e.target.value)}
                placeholder="Preset name (e.g. Late Night Podcast)"
                className="vf-input flex-1 h-8 text-xs"
              />
              <button
                type="button"
                onClick={onSavePreset}
                className="vf-btn vf-btn-primary h-8 shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Save Preset</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-64 overflow-y-auto vf-scroll pr-1">
            {customPresets.map((preset) => {
              const isActive = activePresetId === preset.id;
              return (
                <div
                  key={preset.id}
                  className={`p-3 rounded-md border transition-colors ${
                    isActive ? 'bg-elevated border-brand' : 'bg-surface border-line'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 mb-1">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-content flex items-center gap-1.5 truncate">
                        <span className="truncate">{preset.name}</span>
                        {isActive && <span className="vf-chip vf-chip-amber">Active</span>}
                      </div>
                      <p className="text-2xs font-mono text-content-muted mt-0.5 truncate">
                        {preset.voiceName || preset.voiceId} · {preset.language || 'en-US'}
                      </p>
                    </div>
                  </div>
                  {preset.description && (
                    <p className="text-2xs text-content-secondary line-clamp-1 mb-2">{preset.description}</p>
                  )}
                  <div className="flex items-center justify-between pt-2 border-t border-line">
                    <button
                      type="button"
                      onClick={() => onApplyCustomPreset(preset)}
                      className={`vf-btn h-6 px-2.5 text-2xs ${isActive ? 'vf-btn-primary' : ''}`}
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>{isActive ? 'Loaded' : 'Load'}</span>
                    </button>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => onExportPreset(preset, e)}
                        className="vf-icon-btn w-6 h-6"
                        aria-label={`Export ${preset.name}`}
                        title="Export .json"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => onDeletePreset(preset.id, e)}
                        className="vf-icon-btn w-6 h-6 hover:text-danger"
                        aria-label={`Delete ${preset.name}`}
                        title="Delete preset"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
