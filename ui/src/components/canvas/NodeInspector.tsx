import React, { useMemo, useState } from 'react';
import { X, Sliders, Trash2, ArrowRightLeft, Volume2, Mic, Copy, Clipboard, FileText, Layers, Gauge, Radio, Users, ShieldCheck, Upload, Activity } from 'lucide-react';
import { NodeExecutionState, PipelineNode, Voice } from '../../types';
import { describeStageOutput, formatDurationMs } from '../../utils/pipelineTelemetry';
import { StudioFader, StudioSelect, StudioSelectOption, StudioSwitch } from '../common/StudioControls';
import { ALL_646_LANGUAGES } from '../../services/languageDetector';
import { useAppSelector } from '../../store';
import { sortVoicesFavoritesFirst } from '../../utils/voiceFavorites';

function computeInspectorEqCurve(lowDb: number, midDb: number, highDb: number, width = 260, height = 46): string {
  const pts: string[] = [];
  const midY = height * 0.5;
  const scaleY = 1.45;
  const steps = 40;
  for (let i = 0; i <= steps; i++) {
    const xNorm = i / steps;
    const freq = 50 * Math.pow(320, xNorm);
    const lowW = 1 / (1 + Math.pow(freq / 250, 2));
    const midDist = Math.log10(freq / 1000);
    const midW = Math.exp(-(midDist * midDist) / 0.16);
    const highW = 1 / (1 + Math.pow(4000 / freq, 2));
    const db = lowDb * lowW + midDb * midW + highDb * highW;
    const x = (xNorm * width).toFixed(1);
    const y = Math.min(height - 3, Math.max(3, midY - db * scaleY)).toFixed(1);
    pts.push(`${i === 0 ? 'M' : 'L'}${x},${y}`);
  }
  return pts.join(' ');
}

interface NodeInspectorProps {
  node: PipelineNode | null;
  allNodes?: PipelineNode[];
  voices: Voice[];
  /** Latest execution state for this node, when a run exists. */
  executionState?: NodeExecutionState;
  /** Browser-uploaded background bed info for AudioMux nodes. */
  backgroundAudioName?: string | null;
  onPickBackgroundAudio?: () => void;
  onClearBackgroundAudio?: () => void;
  onClose: () => void;
  onUpdateParams: (nodeId: string, params: Record<string, any>) => void;
  onUpdateName?: (nodeId: string, name: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  onDuplicateNode?: (nodeId: string) => void;
  onCopyNodeJson?: (node: PipelineNode) => void;
}

export const NodeInspector: React.FC<NodeInspectorProps> = ({
  node,
  allNodes,
  voices,
  executionState,
  backgroundAudioName,
  onPickBackgroundAudio,
  onClearBackgroundAudio,
  onClose,
  onUpdateParams,
  onUpdateName,
  onDeleteNode,
  onDuplicateNode,
  onCopyNodeJson,
}) => {
  const [newSpeakerName, setNewSpeakerName] = useState('');
  const [showAddSpeaker, setShowAddSpeaker] = useState(false);
  const [inspectorHint, setInspectorHint] = useState<string | null>(null);
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const usableVoices = voices.filter((v) => v.engine_id !== 'mock-tts');

  const voiceOptions = useMemo<StudioSelectOption<string>[]>(
    () =>
      sortVoicesFavoritesFirst(usableVoices.length > 0 ? usableVoices : voices, favoriteVoiceIds).map((v) => ({
        value: v.id,
        label: v.name,
        badge: v.language,
        keywords: `${v.engine_id} ${v.language}`,
        favorite: favoriteVoiceIds.includes(v.id),
      })),
    [usableVoices, voices, favoriteVoiceIds]
  );

  const asrLanguageOptions = useMemo<StudioSelectOption<string>[]>(
    () => [
      { value: 'auto', label: 'Auto-Detect Spoken Language', badge: 'AUTO' },
      ...ALL_646_LANGUAGES.filter((l) => l.code !== 'AUTO').map((l) => ({
        value: l.code,
        label: l.name,
        badge: l.code,
      })),
    ],
    []
  );

  if (!node) return null;

  const handleChange = (key: string, value: any) => {
    onUpdateParams(node.id, {
      ...node.params,
      [key]: value,
    });
  };

  const handleAutoDetectSpeakers = () => {
    if (!allNodes) return;
    setInspectorHint(null);
    const textInputs = allNodes.filter((n) => n.node_type === 'text_input');
    const discoveredSpeakers = new Set<string>();

    for (const inputNode of textInputs) {
      const text = inputNode.params.text || '';
      const lines = text.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        let speaker = '';
        if (trimmed.includes(':')) {
          speaker = trimmed.split(':')[0].trim();
        } else if (trimmed.startsWith('[') && trimmed.includes(']')) {
          speaker = trimmed.substring(1, trimmed.indexOf(']')).trim();
        } else if (trimmed.startsWith('(') && trimmed.includes(')')) {
          speaker = trimmed.substring(1, trimmed.indexOf(')')).trim();
        }
        if (speaker && speaker.length > 0 && speaker.length < 32) {
          discoveredSpeakers.add(speaker);
        }
      }
    }

    if (discoveredSpeakers.size > 0) {
      const currentMap = { ...(node.params.speaker_map || {}) };
      const speakerList = Array.from(discoveredSpeakers);
      speakerList.forEach((spk, idx) => {
        if (!currentMap[spk]) {
          const pool = usableVoices.length > 0 ? usableVoices : voices;
          const assignedVoice = pool[idx % pool.length]?.id || node.params.default_voice || 'en-US-AriaNeural';
          currentMap[spk] = assignedVoice;
        }
      });
      handleChange('speaker_map', currentMap);
      setInspectorHint(`Mapped ${speakerList.length} speaker(s) from script.`);
    } else {
      setInspectorHint('No speaker prefixes found. Format script lines as "Speaker: Line".');
    }
  };

  return (
    <aside className="fixed inset-y-0 right-0 z-40 w-[88vw] max-w-[320px] lg:static lg:w-80 border-l border-line bg-surface flex flex-col h-full lg:z-10 select-none shadow-xl lg:shadow-none">
      <div className="h-12 px-4 border-b border-line flex items-center justify-between bg-app shrink-0">
        <div className="flex items-center space-x-2">
          <Sliders className="w-4 h-4 text-content-muted" />
          <span className="text-xs font-semibold tracking-wider text-content">
            Node Inspector
          </span>
        </div>
        <div className="flex items-center space-x-1">
          {onCopyNodeJson && (
            <button
              onClick={() => onCopyNodeJson(node)}
              className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors"
              title="Copy Node JSON (Ctrl+C)"
            >
              <Clipboard className="w-3.5 h-3.5" />
            </button>
          )}
          {onDuplicateNode && (
            <button
              onClick={() => onDuplicateNode(node.id)}
              className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors"
              title="Duplicate Node (Ctrl+D)"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          )}
          {onDeleteNode && (
            <button
              onClick={() => onDeleteNode(node.id)}
              className="p-1 rounded text-content-muted hover:text-danger hover:bg-elevated transition-colors"
              title="Delete Node (Del)"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            onClick={onClose}
            className="p-1 rounded text-content-secondary hover:text-content hover:bg-elevated transition-colors"
            title="Close Inspector"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="p-4 space-y-5 flex-1 overflow-y-auto font-sans text-xs">
        <div>
          <label className="block text-2xs font-mono text-content-secondary mb-1">
            Node Name
          </label>
          <input
            type="text"
            value={node.name}
            onChange={(e) => onUpdateName?.(node.id, e.target.value)}
            placeholder="Node Name"
            className="w-full vf-input px-3 text-content font-mono text-xs h-8"
          />
        </div>

        {executionState && executionState.status !== 'idle' && (
          <div className="space-y-1.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
              <span className="flex items-center gap-1.5 text-content font-semibold text-xs">
                <Activity className="w-3.5 h-3.5 text-content-muted" />
                <span>Last Run</span>
              </span>
              <span
                className={`text-2xs font-mono ${
                  executionState.status === 'success'
                    ? 'text-success'
                    : executionState.status === 'error'
                    ? 'text-danger'
                    : executionState.status === 'bypassed'
                    ? 'text-content-muted'
                    : 'text-brand'
                }`}
              >
                {executionState.status === 'waiting' ? 'queued' : executionState.status}
                {typeof executionState.latencyMs === 'number'
                  ? ` · ${formatDurationMs(executionState.latencyMs)}`
                  : ''}
              </span>
            </div>
            {executionState.message && (
              <p className="text-2xs text-content-secondary leading-relaxed">{executionState.message}</p>
            )}
            {executionState.output && (
              <div className="space-y-1 text-2xs font-mono text-content-secondary">
                {describeStageOutput(executionState.output).map((line) => (
                  <div key={line}>{line}</div>
                ))}
              </div>
            )}
            {!executionState.output && executionState.status === 'success' && (
              <p className="text-2xs text-content-muted font-mono">No media summary reported for this stage.</p>
            )}
          </div>
        )}

        {node.node_type === 'character_voice' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <Mic className="w-3.5 h-3.5 text-content-muted" />
              <span>Character Dialogue &amp; Voice</span>
            </div>

            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Character Name
              </label>
              <input
                type="text"
                value={node.params.character_name || ''}
                onChange={(e) => handleChange('character_name', e.target.value)}
                placeholder="e.g. Captain, Narrator, AI Co-pilot"
                className="vf-input px-2.5 text-content font-mono text-xs h-8"
              />
            </div>

            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Assigned Voice
              </label>
              <StudioSelect
                aria-label="Character assigned voice"
                searchable
                searchPlaceholder="Filter voices…"
                size="sm"
                value={node.params.voice_id || 'en-US-AriaNeural'}
                onChange={(v) => handleChange('voice_id', v)}
                options={voiceOptions}
              />
            </div>

            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Dialogue Line
              </label>
              <textarea
                rows={4}
                value={node.params.text || ''}
                onChange={(e) => handleChange('text', e.target.value)}
                className="vf-input p-2.5 text-content text-xs resize-none leading-relaxed font-sans h-auto"
                placeholder="Enter character spoken line..."
              />
            </div>

            <div className="space-y-3 pt-2 border-t border-line">
              <StudioFader
                compact
                label="Speaking rate"
                min={0.5}
                max={2.0}
                step={0.05}
                defaultValue={1.0}
                value={node.params.speed ?? 1.0}
                onChange={(v) => handleChange('speed', v)}
                valueDisplay={`${(node.params.speed ?? 1.0).toFixed(2)}x`}
              />
              <StudioFader
                compact
                label="Pitch shift"
                min={-12}
                max={12}
                step={1}
                defaultValue={0}
                value={node.params.pitch ?? 0}
                onChange={(v) => handleChange('pitch', Math.round(v))}
                valueDisplay={`${(node.params.pitch ?? 0) > 0 ? `+${node.params.pitch}` : node.params.pitch ?? 0} st`}
              />
            </div>
          </div>
        )}

        {node.node_type === 'text_input' && (
          <div>
            <label className="block text-2xs font-mono text-content-secondary mb-1">
              Script Text
            </label>
            <textarea
              rows={8}
              value={node.params.text || ''}
              onChange={(e) => handleChange('text', e.target.value)}
              className="vf-input p-2.5 text-content text-xs resize-none leading-relaxed font-sans h-auto"
              placeholder="Enter narrative or dialog (e.g. Host: Welcome to the studio! \n Guest: Happy to be here!)"
            />
            <p className="text-2xs text-content-muted font-mono mt-1.5">
              Tip: Prefix lines with <code className="text-content font-semibold">Speaker:</code> or <code className="text-content font-semibold">[Speaker]</code> for automatic multi-voice allocation.
            </p>
          </div>
        )}

        {node.node_type === 'speaker_parser' && (
          <div className="space-y-3 bg-well p-3 rounded-lg border border-line">
            <div className="flex items-center space-x-2 text-content font-semibold text-xs">
              <Mic className="w-4 h-4" />
              <span>Speaker Script Parser</span>
            </div>
              <p className="text-2xs text-content-secondary leading-relaxed">
              Splits incoming narrative text into discrete chronological speaker segments for podcast and comms mastering.
            </p>
              <div className="bg-well p-2.5 rounded border border-line text-2xs font-mono space-y-1 text-content-muted">
                <div className="text-content-secondary font-bold text-2xs">Supported Formats:</div>
              <div><span className="text-content">Host:</span> Welcome to the show.</div>
              <div><span className="text-content-secondary">[Guest]</span> Great to be here!</div>
              <div><span className="text-content-muted">(Dispatch)</span> Radio check complete.</div>
            </div>
          </div>
        )}

        {node.node_type === 'voice_assigner' && (
          <div className="space-y-4">
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Default Voice Profile
              </label>
              <StudioSelect
                aria-label="Default voice profile"
                searchable
                searchPlaceholder="Filter voices…"
                size="sm"
                value={node.params.default_voice || 'en-US-AriaNeural'}
                onChange={(v) => handleChange('default_voice', v)}
                options={voiceOptions}
              />
            </div>

            {/* Multi-Speaker Mapping */}
            <div className="space-y-2 pt-2 border-t border-line">
              <div className="flex items-center justify-between">
                <span className="text-2xs font-mono text-content-secondary">
                  Speaker Voice Mapping
                </span>
                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={handleAutoDetectSpeakers}
                    className="vf-btn h-6 px-2 text-2xs font-mono"
                    title="Auto-scan script nodes and populate all speakers"
                  >
                    <Users className="w-3 h-3" />
                    <span>Auto-Detect</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddSpeaker((v) => !v)}
                    className="text-2xs font-mono text-content-secondary hover:text-content px-1.5 py-0.5 rounded bg-elevated border border-line"
                  >
                    + Add
                  </button>
                </div>
              </div>

              {inspectorHint && (
                <div className="text-2xs font-mono text-content-secondary bg-well border border-line rounded px-2 py-1">
                  {inspectorHint}
                </div>
              )}

              {showAddSpeaker && (
                <div className="flex items-center space-x-1.5 bg-well p-2 rounded border border-line">
                  <input
                    type="text"
                    value={newSpeakerName}
                    onChange={(e) => setNewSpeakerName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newSpeakerName.trim()) {
                        const pool = usableVoices.length > 0 ? usableVoices : voices;
                        handleChange('speaker_map', {
                          ...(node.params.speaker_map || {}),
                          [newSpeakerName.trim()]: pool[0]?.id || 'en-US-AriaNeural',
                        });
                        setNewSpeakerName('');
                        setShowAddSpeaker(false);
                      }
                    }}
                    placeholder="Speaker name (e.g. Host)"
                    className="vf-input px-2 text-xs text-content font-mono h-7"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!newSpeakerName.trim()) return;
                      const pool = usableVoices.length > 0 ? usableVoices : voices;
                      handleChange('speaker_map', {
                        ...(node.params.speaker_map || {}),
                        [newSpeakerName.trim()]: pool[0]?.id || 'en-US-AriaNeural',
                      });
                      setNewSpeakerName('');
                      setShowAddSpeaker(false);
                    }}
                    className="vf-btn vf-btn-primary h-6 px-2 text-2xs"
                  >
                    Add
                  </button>
                </div>
              )}

              {node.params.speaker_map &&
                Object.entries(node.params.speaker_map).map(([speaker, voiceId]) => (
                  <div key={speaker} className="bg-well p-2.5 rounded border border-line space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-content text-xs">{speaker}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const next = { ...node.params.speaker_map };
                          delete next[speaker];
                          handleChange('speaker_map', next);
                        }}
                        className="text-content-muted hover:text-danger transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <StudioSelect
                      aria-label={`Voice for ${speaker}`}
                      searchable
                      size="sm"
                      value={voiceId as string}
                      options={voiceOptions}
                      onChange={(nextV) => {
                        handleChange('speaker_map', {
                          ...node.params.speaker_map,
                          [speaker]: nextV,
                        });
                      }}
                    />
                  </div>
                ))}
            </div>
          </div>
        )}

        {node.node_type === 'audio_filter' && (
          <div className="space-y-3.5">
            <div className="bg-well p-3 rounded border border-line">
              <StudioFader
                compact
                label="Peak normalization"
                min={0.5}
                max={1.0}
                step={0.01}
                defaultValue={0.95}
                value={node.params.normalize_peak ?? 0.95}
                onChange={(v) => handleChange('normalize_peak', v)}
                valueDisplay={`${((node.params.normalize_peak ?? 0.95) * 100).toFixed(0)}%`}
              />
            </div>

            <div className="bg-well p-3 rounded border border-line space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <StudioSwitch
                  size="sm"
                  checked={Boolean(node.params.silence_trim)}
                  label="Silence Trimmer"
                  onChange={(on) => {
                    if (on) {
                      handleChange('silence_trim', { threshold_dbfs: -45, padding_ms: 30 });
                    } else {
                      const next = { ...node.params };
                      delete next.silence_trim;
                      onUpdateParams(node.id, next);
                    }
                  }}
                />
                {node.params.silence_trim && <span className="vf-chip vf-chip-amber">On</span>}
              </div>
              {node.params.silence_trim && (
                <div className="space-y-2.5 pt-2 border-t border-line">
                  <StudioFader
                    compact
                    label="Threshold"
                    min={-60}
                    max={-20}
                    step={1}
                    defaultValue={-45}
                    value={node.params.silence_trim.threshold_dbfs ?? -45}
                    onChange={(v) =>
                      handleChange('silence_trim', {
                        ...node.params.silence_trim,
                        threshold_dbfs: Math.round(v),
                      })
                    }
                    valueDisplay={`${node.params.silence_trim.threshold_dbfs ?? -45} dBFS`}
                  />
                  <StudioFader
                    compact
                    label="Padding decay"
                    min={0}
                    max={100}
                    step={5}
                    defaultValue={30}
                    value={node.params.silence_trim.padding_ms ?? 30}
                    onChange={(v) =>
                      handleChange('silence_trim', {
                        ...node.params.silence_trim,
                        padding_ms: Math.round(v),
                      })
                    }
                    valueDisplay={`${node.params.silence_trim.padding_ms ?? 30} ms`}
                  />
                </div>
              )}
            </div>

            <div className="bg-well p-3 rounded border border-line space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <StudioSwitch
                  size="sm"
                  checked={Boolean(node.params.eq)}
                  label="3-Band Parametric EQ"
                  onChange={(on) => {
                    if (on) {
                      handleChange('eq', { low_gain_db: 0.0, mid_gain_db: 0.0, high_gain_db: 0.0 });
                    } else {
                      const next = { ...node.params };
                      delete next.eq;
                      onUpdateParams(node.id, next);
                    }
                  }}
                />
                {node.params.eq && <span className="vf-chip vf-chip-amber">On</span>}
              </div>

              {node.params.eq && (
                <div className="space-y-2.5 pt-2 border-t border-line">
                  <div className="bg-surface border border-line rounded p-1.5">
                    <svg viewBox="0 0 260 46" className="w-full h-11 block" aria-hidden="true">
                      <line x1="0" y1="23" x2="260" y2="23" stroke="rgba(255,255,255,0.12)" strokeDasharray="3 3" />
                      <path
                        d={computeInspectorEqCurve(
                          node.params.eq.low_gain_db ?? 0,
                          node.params.eq.mid_gain_db ?? 0,
                          node.params.eq.high_gain_db ?? 0
                        )}
                        fill="none"
                        stroke="#F5A524"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                      />
                    </svg>
                  </div>
                  <StudioFader
                    compact
                    label="Low shelf (250Hz)"
                    min={-12}
                    max={12}
                    step={0.5}
                    defaultValue={0}
                    value={node.params.eq.low_gain_db ?? 0}
                    onChange={(v) =>
                      handleChange('eq', { ...node.params.eq, low_gain_db: v })
                    }
                    valueDisplay={`${(node.params.eq.low_gain_db ?? 0) > 0 ? `+${node.params.eq.low_gain_db}` : node.params.eq.low_gain_db ?? 0} dB`}
                  />
                  <StudioFader
                    compact
                    label="Mid peak (1kHz)"
                    min={-12}
                    max={12}
                    step={0.5}
                    defaultValue={0}
                    value={node.params.eq.mid_gain_db ?? 0}
                    onChange={(v) =>
                      handleChange('eq', { ...node.params.eq, mid_gain_db: v })
                    }
                    valueDisplay={`${(node.params.eq.mid_gain_db ?? 0) > 0 ? `+${node.params.eq.mid_gain_db}` : node.params.eq.mid_gain_db ?? 0} dB`}
                  />
                  <StudioFader
                    compact
                    label="High shelf (4kHz)"
                    min={-12}
                    max={12}
                    step={0.5}
                    defaultValue={0}
                    value={node.params.eq.high_gain_db ?? 0}
                    onChange={(v) =>
                      handleChange('eq', { ...node.params.eq, high_gain_db: v })
                    }
                    valueDisplay={`${(node.params.eq.high_gain_db ?? 0) > 0 ? `+${node.params.eq.high_gain_db}` : node.params.eq.high_gain_db ?? 0} dB`}
                  />
                </div>
              )}
            </div>

            <div className="bg-well p-3 rounded border border-line space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <StudioSwitch
                  size="sm"
                  checked={Boolean(node.params.compressor)}
                  label="Dynamic Compressor"
                  onChange={(on) => {
                    if (on) {
                      handleChange('compressor', {
                        threshold_dbfs: -18.0,
                        ratio: 3.0,
                        attack_ms: 15.0,
                        release_ms: 100.0,
                        makeup_gain_db: 2.0,
                      });
                    } else {
                      const next = { ...node.params };
                      delete next.compressor;
                      onUpdateParams(node.id, next);
                    }
                  }}
                />
                {node.params.compressor && <span className="vf-chip vf-chip-amber">On</span>}
              </div>

              {node.params.compressor && (
                <div className="space-y-2.5 pt-2 border-t border-line">
                  <StudioFader
                    compact
                    label="Threshold"
                    min={-36}
                    max={-6}
                    step={1}
                    defaultValue={-18}
                    value={node.params.compressor.threshold_dbfs ?? -18}
                    onChange={(v) =>
                      handleChange('compressor', { ...node.params.compressor, threshold_dbfs: Math.round(v) })
                    }
                    valueDisplay={`${node.params.compressor.threshold_dbfs ?? -18} dBFS`}
                  />
                  <StudioFader
                    compact
                    label="Ratio"
                    min={1.5}
                    max={8}
                    step={0.5}
                    defaultValue={3}
                    value={node.params.compressor.ratio ?? 3}
                    onChange={(v) =>
                      handleChange('compressor', { ...node.params.compressor, ratio: v })
                    }
                    valueDisplay={`${node.params.compressor.ratio ?? 3}:1`}
                  />
                  <StudioFader
                    compact
                    label="Attack"
                    min={1}
                    max={80}
                    step={1}
                    defaultValue={15}
                    value={node.params.compressor.attack_ms ?? 15}
                    onChange={(v) =>
                      handleChange('compressor', { ...node.params.compressor, attack_ms: Math.round(v) })
                    }
                    valueDisplay={`${node.params.compressor.attack_ms ?? 15} ms`}
                  />
                  <StudioFader
                    compact
                    label="Release"
                    min={20}
                    max={500}
                    step={10}
                    defaultValue={100}
                    value={node.params.compressor.release_ms ?? 100}
                    onChange={(v) =>
                      handleChange('compressor', { ...node.params.compressor, release_ms: Math.round(v) })
                    }
                    valueDisplay={`${node.params.compressor.release_ms ?? 100} ms`}
                  />
                  <StudioFader
                    compact
                    label="Makeup gain"
                    min={0}
                    max={12}
                    step={0.5}
                    defaultValue={2}
                    value={node.params.compressor.makeup_gain_db ?? 2}
                    onChange={(v) =>
                      handleChange('compressor', { ...node.params.compressor, makeup_gain_db: v })
                    }
                    valueDisplay={`+${node.params.compressor.makeup_gain_db ?? 2} dB`}
                  />
                </div>
              )}
            </div>

            <div className="bg-well p-3 rounded border border-line space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <StudioSwitch
                  size="sm"
                  checked={Boolean(node.params.limiter)}
                  label="Brickwall Limiter"
                  onChange={(on) => {
                    if (on) {
                      handleChange('limiter', { ceiling_dbfs: -0.5 });
                    } else {
                      const next = { ...node.params };
                      delete next.limiter;
                      onUpdateParams(node.id, next);
                    }
                  }}
                />
                {node.params.limiter && <span className="vf-chip vf-chip-amber">On</span>}
              </div>

              {node.params.limiter && (
                <div className="pt-2 border-t border-line">
                  <StudioFader
                    compact
                    label="Ceiling"
                    min={-6.0}
                    max={-0.1}
                    step={0.1}
                    defaultValue={-0.5}
                    value={node.params.limiter.ceiling_dbfs ?? -0.5}
                    onChange={(v) =>
                      handleChange('limiter', { ...node.params.limiter, ceiling_dbfs: v })
                    }
                    valueDisplay={`${node.params.limiter.ceiling_dbfs ?? -0.5} dBFS`}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {node.node_type === 'synthesizer' && (
          <div className="space-y-3.5">
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Fallback Voice (when no upstream assignment)
              </label>
              <StudioSelect
                aria-label="Synthesizer fallback voice"
                searchable
                size="sm"
                value={node.params.voice || 'en-US-AriaNeural'}
                onChange={(v) => handleChange('voice', v)}
                options={voiceOptions}
              />
            </div>

            <div className="bg-well p-3 rounded border border-line">
              <StudioFader
                compact
                label="Speaking rate"
                min={0.5}
                max={2.0}
                step={0.05}
                defaultValue={1.0}
                value={node.params.speed ?? 1.0}
                onChange={(v) => handleChange('speed', v)}
                valueDisplay={`${(node.params.speed ?? 1.0).toFixed(2)}x`}
              />
            </div>

            <div className="bg-well p-3 rounded border border-line">
              <StudioFader
                compact
                label="Pitch shift"
                min={-12}
                max={12}
                step={0.5}
                defaultValue={0}
                value={node.params.pitch ?? 0}
                onChange={(v) => handleChange('pitch', v)}
                valueDisplay={`${(node.params.pitch ?? 0) > 0 ? `+${node.params.pitch}` : node.params.pitch ?? 0} st`}
              />
            </div>
          </div>
        )}

        {node.node_type === 'audio_merge' && (
          <div className="bg-well p-3 rounded border border-line space-y-3">
            <StudioFader
              compact
              label="Inter-speaker pause"
              min={0}
              max={1000}
              step={20}
              defaultValue={150}
              value={node.params.pause_ms ?? 150}
              onChange={(v) => handleChange('pause_ms', Math.round(v))}
              valueDisplay={`${node.params.pause_ms ?? 150} ms`}
            />
            <div className="grid grid-cols-2 gap-1.5 pt-1">
              {[
                { label: 'Rapid Comms', ms: 80 },
                { label: 'Conversational', ms: 150 },
                { label: 'Podcast Studio', ms: 220 },
                { label: 'Dramatic Pause', ms: 450 },
              ].map((p) => (
                <button
                  key={p.ms}
                  type="button"
                  onClick={() => handleChange('pause_ms', p.ms)}
                  className={`py-1 px-2 text-2xs font-mono rounded border transition-colors ${
                    (node.params.pause_ms ?? 150) === p.ms
                      ? 'bg-elevated border-line-strong text-content font-semibold'
                      : 'bg-surface border-line text-content-secondary hover:border-line-strong'
                  }`}
                >
                  {p.label} ({p.ms}ms)
                </button>
              ))}
            </div>
          </div>
        )}

        {node.node_type === 'output_sink' && (
          <div className="space-y-3 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs">
              <Volume2 className="w-3.5 h-3.5 text-content-muted" />
              <span>Master Audio Output</span>
            </div>
            <p className="text-2xs text-content-secondary leading-relaxed">
              Finalizes the run: if the synthesized segments have not been merged yet, they are
              joined with a 100 ms pause into the master WAV. The pipeline endpoint always encodes
              the final master as 16-bit WAV.
            </p>
            <div className="space-y-1.5 pt-1 text-2xs font-mono text-content-secondary border-t border-line">
              <div className="flex justify-between">
                <span>Output:</span>
                <span className="text-content">RIFF WAV · PCM 16-bit</span>
              </div>
              <div className="flex justify-between">
                <span>Sample rate:</span>
                <span className="text-content">Pipeline mix rate</span>
              </div>
            </div>
          </div>
        )}

        {node.node_type === 'asr_transcriber' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <Radio className="w-3.5 h-3.5 text-content-muted" />
              <span>ASR Audio Transcriber</span>
            </div>
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Model Engine
              </label>
              <StudioSelect
                aria-label="ASR model engine"
                searchable={false}
                size="sm"
                value={node.params.model || 'whisper-base'}
                onChange={(v) => handleChange('model', v)}
                options={[
                  { value: 'whisper-base', label: 'Whisper Base (Local / Low Latency)' },
                  { value: 'whisper-small', label: 'Whisper Small (Local / Higher Accuracy)' },
                  { value: 'whisper-large-v3', label: 'Whisper Large v3 (External API Only)' },
                ]}
              />
            </div>
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Spoken Language ({ALL_646_LANGUAGES.length})
              </label>
              <StudioSelect
                aria-label="ASR spoken language"
                searchable
                searchPlaceholder="Filter 646 languages…"
                size="sm"
                value={node.params.language || 'auto'}
                onChange={(v) => handleChange('language', v)}
                options={asrLanguageOptions}
              />
            </div>
            <StudioSwitch
              size="sm"
              checked={node.params.word_timestamps ?? true}
              onChange={(on) => handleChange('word_timestamps', on)}
              label="Word Timestamps"
            />
          </div>
        )}

        {node.node_type === 'diarization' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <Users className="w-3.5 h-3.5 text-content-muted" />
              <span>Speaker Label Rotation</span>
            </div>
            <p className="text-2xs text-content-secondary leading-relaxed">
              Heuristic labeling only: assigns placeholder speaker labels round-robin to
              narrators/unlabeled segments. It does not analyze voice acoustics.
            </p>
            <StudioFader
              compact
              label="Max speakers"
              min={1}
              max={8}
              step={1}
              defaultValue={4}
              value={node.params.max_speakers ?? 4}
              onChange={(v) => handleChange('max_speakers', Math.round(v))}
              valueDisplay={`${node.params.max_speakers ?? 4}`}
            />
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Speaker Label Prefix
              </label>
              <input
                type="text"
                value={node.params.speaker_prefix || 'Speaker'}
                onChange={(e) => handleChange('speaker_prefix', e.target.value)}
                placeholder="Speaker"
                className="vf-input h-8 px-2.5 text-content text-xs font-mono"
              />
            </div>
          </div>
        )}

        {node.node_type === 'document_chunker' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <FileText className="w-3.5 h-3.5 text-content-muted" />
              <span>Script Segment Splitter</span>
            </div>
            <p className="text-2xs text-content-secondary leading-relaxed">
              Splits the current script line-by-line into segments, recognizing{' '}
              <code className="font-mono text-content">Speaker: line</code> prefixes. Lines
              without a speaker prefix use the default speaker below.
            </p>
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Default Speaker
              </label>
              <input
                type="text"
                value={node.params.default_speaker || 'Narrator'}
                onChange={(e) => handleChange('default_speaker', e.target.value)}
                placeholder="Narrator"
                className="vf-input h-8 px-2.5 text-content text-xs font-mono"
              />
            </div>
          </div>
        )}

        {node.node_type === 'audio_time_stretch' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <Gauge className="w-3.5 h-3.5 text-content-muted" />
              <span>Time Stretch &amp; Tempo</span>
            </div>
            <StudioFader
              compact
              label="Speed ratio"
              min={0.5}
              max={2.0}
              step={0.05}
              defaultValue={1.0}
              value={node.params.stretch_ratio ?? 1.0}
              onChange={(v) => handleChange('stretch_ratio', v)}
              valueDisplay={`${(node.params.stretch_ratio ?? 1.0).toFixed(2)}x`}
            />
            <p className="text-2xs text-content-secondary leading-relaxed">
              Uses WSOLA time stretching, so pitch is always preserved.
            </p>
          </div>
        )}

        {node.node_type === 'audio_mux' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <Layers className="w-3.5 h-3.5 text-content-muted" />
              <span>Background Audio Mixer</span>
            </div>
            <StudioFader
              compact
              label="Voice volume"
              min={0}
              max={2}
              step={0.05}
              defaultValue={1.0}
              value={node.params.voice_volume ?? 1.0}
              onChange={(v) => handleChange('voice_volume', v)}
              valueDisplay={`${(node.params.voice_volume ?? 1.0).toFixed(2)}×`}
            />
            <StudioFader
              compact
              label="Background volume"
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.15}
              value={node.params.background_volume ?? 0.15}
              onChange={(v) => handleChange('background_volume', v)}
              valueDisplay={`${(node.params.background_volume ?? 0.15).toFixed(2)}×`}
            />
            <StudioSwitch
              size="sm"
              checked={node.params.ducking ?? true}
              onChange={(on) => handleChange('ducking', on)}
              label="Duck background under speech"
            />
            <div className="space-y-1.5">
              <label className="block text-2xs font-mono text-content-secondary">
                Background bed (browser upload)
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={onPickBackgroundAudio}
                  disabled={!onPickBackgroundAudio}
                  className="vf-btn h-7 px-2.5 text-2xs font-mono"
                >
                  <Upload className="w-3 h-3" />
                  <span>{backgroundAudioName ? 'Replace WAV…' : 'Upload WAV…'}</span>
                </button>
                {backgroundAudioName && (
                  <>
                    <span className="text-2xs font-mono text-content truncate max-w-[110px]" title={backgroundAudioName}>
                      {backgroundAudioName}
                    </span>
                    <button
                      type="button"
                      onClick={onClearBackgroundAudio}
                      disabled={!onClearBackgroundAudio}
                      className="vf-btn h-7 px-2 text-2xs font-mono hover:text-danger"
                      title="Clear uploaded background bed"
                    >
                      Clear
                    </button>
                  </>
                )}
              </div>
              <p className="text-2xs text-content-muted leading-relaxed">
                Uploaded PCM/WAV is sent with this run and used by every AudioMux node. It never leaves
                this request as a stored file.
              </p>
            </div>
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Background WAV path (server-local fallback)
              </label>
              <input
                type="text"
                value={node.params.background_audio_path || ''}
                onChange={(e) => handleChange('background_audio_path', e.target.value)}
                placeholder="C:\\audio\\music.wav"
                className="vf-input h-8 px-2.5 text-content text-xs font-mono"
              />
              <p className="text-2xs text-content-muted mt-1 leading-relaxed">
                Used only when no browser upload is loaded. The server must be able to read this path.
                Without any background, the node merges synthesized segments with a 100 ms pause.
              </p>
            </div>
          </div>
        )}

        {node.node_type === 'watermark' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <ShieldCheck className="w-3.5 h-3.5 text-content-muted" />
              <span>Provenance Audio Watermark</span>
            </div>
            <StudioFader
              compact
              label="Embed strength"
              min={0.001}
              max={0.012}
              step={0.0005}
              defaultValue={0.0035}
              value={node.params.strength ?? 0.0035}
              onChange={(v) => handleChange('strength', v)}
              valueDisplay={`${((node.params.strength ?? 0.0035) * 1000).toFixed(1)}‰`}
            />
            <div>
              <label className="block text-2xs font-mono text-content-secondary mb-1">
                Payload (u16, shown as hex)
              </label>
              <input
                type="number"
                min={0}
                max={65535}
                step={1}
                value={typeof node.params.payload === 'number' ? node.params.payload : 0x5658}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  const clamped = Number.isFinite(parsed) ? Math.min(65535, Math.max(0, parsed)) : 0x5658;
                  handleChange('payload', clamped);
                }}
                className="vf-input h-8 px-2.5 text-content text-xs font-mono"
              />
              <p className="text-2xs text-content-muted mt-1 leading-relaxed">
                Default 0x5658 ("VX"). Same payload is required when verifying the watermark.
              </p>
            </div>
          </div>
        )}

        {node.node_type === 'voice_conversion' && (
          <div className="space-y-3.5 bg-well p-3 rounded-md border border-line">
            <div className="flex items-center gap-2 text-content font-semibold text-xs border-b border-line pb-2">
              <ArrowRightLeft className="w-3.5 h-3.5 text-content-muted" />
              <span>DSP Voice Morph &amp; Warmth</span>
            </div>
            <p className="text-2xs text-content-secondary leading-relaxed">
              Purely signal-processing on the current audio: WSOLA pitch shift plus harmonic
              warmth. It does <span className="text-content font-semibold">not</span> perform neural
              speaker-to-speaker voice conversion.
            </p>
            <StudioFader
              compact
              label="Pitch shift"
              min={-12}
              max={12}
              step={1}
              defaultValue={0}
              value={node.params.pitch_shift_semitones ?? 0}
              onChange={(v) => handleChange('pitch_shift_semitones', Math.round(v))}
              valueDisplay={`${node.params.pitch_shift_semitones ?? 0} st`}
            />
            <StudioFader
              compact
              label="Timbre warmth"
              min={0}
              max={1}
              step={0.05}
              defaultValue={0.45}
              value={node.params.timbre_warmth ?? 0.45}
              onChange={(v) => handleChange('timbre_warmth', v)}
              valueDisplay={`${Math.round((node.params.timbre_warmth ?? 0.45) * 100)}%`}
            />
          </div>
        )}
      </div>

      {/* Node Actions Bottom Bar */}
      <div className="px-3 py-2.5 border-t border-line bg-ink-900 flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5 min-w-0">
          {onDuplicateNode && (
            <button
              type="button"
              onClick={() => onDuplicateNode(node.id)}
              className="vf-btn h-7 px-2.5 whitespace-nowrap shrink-0"
              title="Duplicate node (Ctrl+D)"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Duplicate</span>
            </button>
          )}
          {onCopyNodeJson && (
            <button
              type="button"
              onClick={() => onCopyNodeJson(node)}
              className="vf-btn h-7 px-2.5 whitespace-nowrap shrink-0"
              title="Copy JSON to clipboard"
            >
              <Clipboard className="w-3.5 h-3.5" />
              <span>Copy JSON</span>
            </button>
          )}
        </div>
        {onDeleteNode && (
          <button
            type="button"
            onClick={() => onDeleteNode(node.id)}
            className="vf-btn vf-tint-danger h-7 px-2.5 whitespace-nowrap shrink-0"
            title="Delete node (Del)"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete</span>
          </button>
        )}
      </div>
    </aside>
  );
};
