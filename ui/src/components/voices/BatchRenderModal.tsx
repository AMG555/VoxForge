import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FileArchive, Globe, Loader2, Upload, X } from 'lucide-react';
import { Voice } from '../../types';
import { api, BatchRenderLinePayload } from '../../services/api';
import { ConsentModal } from '../common/ConsentModal';

interface BatchRenderModalProps {
  isOpen: boolean;
  onClose: () => void;
  voices: Voice[];
  defaultVoiceId: string;
}

/** Same localStorage key as the main Voice Lab cloud-relay disclosure. */
const EDGE_TTS_CLOUD_ACK_KEY = 'voxforge_edge_tts_cloud_ack';

const hasEdgeCloudAcknowledgment = (): boolean => {
  try {
    return window.localStorage.getItem(EDGE_TTS_CLOUD_ACK_KEY) === 'true';
  } catch {
    return false;
  }
};

const HEADER_ALIASES: Record<string, string[]> = {
  id: ['id', 'name', 'scene', 'clip', 'cue', 'label'],
  voice: ['voice', 'speaker', 'voice_id', 'voiceid', 'profile', 'profile_id'],
  text: ['text', 'line', 'dialogue', 'script', 'utterance', 'sentence', 'content'],
  speed: ['speed', 'rate'],
  pitch: ['pitch'],
  language: ['language', 'lang', 'locale'],
  instruct: ['instruct', 'instruction', 'style', 'emotion'],
};

function normHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function findHeaderKey(cell: string): string | null {
  const normalized = normHeader(cell);
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.includes(normalized)) return key;
  }
  return null;
}

/** RFC-4180-style parser for comma/tab scripts with quoted fields and embedded newlines. */
export function parseDelimitedRows(input: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

function detectDelimiter(input: string): string {
  const firstLine = input.split(/\r?\n/).find((line) => line.trim() !== '') || '';
  const tabs = (firstLine.match(/\t/g) || []).length;
  const commasOutsideQuotes = (() => {
    let count = 0;
    let inQuotes = false;
    for (const ch of firstLine) {
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === ',' && !inQuotes) count++;
    }
    return count;
  })();
  if (tabs > commasOutsideQuotes && tabs > 0) return '\t';
  if (commasOutsideQuotes > 0) return ',';
  return '';
}

function parseOptionalNumber(value: string | undefined): number | undefined {
  if (!value || !value.trim()) return undefined;
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : undefined;
}

export function parseBatchInput(input: string): {
  lines: BatchRenderLinePayload[];
  error: string | null;
} {
  const trimmed = input.trim();
  if (!trimmed) return { lines: [], error: null };
  const delimiter = detectDelimiter(trimmed);
  if (!delimiter) {
    const lines: BatchRenderLinePayload[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const text = rawLine.trim();
      if (!text) continue;
      lines.push({ text });
    }
    return { lines, error: null };
  }

  const rows = parseDelimitedRows(trimmed, delimiter);
  if (rows.length === 0) return { lines: [], error: null };
  const headerCells = rows[0].map((cell) => findHeaderKey(cell));
  if (!headerCells.includes('text')) {
    // No recognizable header: treat each physical line as a plain text line,
    // so commas in normal prose never split a sentence.
    const lines: BatchRenderLinePayload[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const text = rawLine.trim();
      if (!text) continue;
      lines.push({ text });
    }
    return { lines, error: null };
  }

  const lines: BatchRenderLinePayload[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const item: BatchRenderLinePayload = { text: '' };
    for (let c = 0; c < headerCells.length; c++) {
      const key = headerCells[c];
      if (!key) continue;
      const value = (row[c] ?? '').trim();
      if (key === 'text') item.text = value;
      else if (value) {
        if (key === 'voice') item.voice = value;
        else if (key === 'id') item.id = value;
        else if (key === 'language') item.language = value;
        else if (key === 'instruct') item.instruct = value;
        else if (key === 'speed') item.speed = parseOptionalNumber(value);
        else if (key === 'pitch') item.pitch = parseOptionalNumber(value);
      }
    }
    if (item.text) lines.push(item);
  }
  if (lines.length === 0) {
    return { lines: [], error: 'No rows with text were found below the header row.' };
  }
  return { lines, error: null };
}

export const BatchRenderModal: React.FC<BatchRenderModalProps> = ({
  isOpen,
  onClose,
  voices,
  defaultVoiceId,
}) => {
  const [rawInput, setRawInput] = useState<string>('');
  const [zipName, setZipName] = useState<string>('voxforge-batch');
  const [defaultVoice, setDefaultVoice] = useState<string>(defaultVoiceId || voices[0]?.id || '');
  const [gapMs, setGapMs] = useState<number>(150);
  const [includeSrt, setIncludeSrt] = useState<boolean>(true);
  const [isRendering, setIsRendering] = useState<boolean>(false);
  const [showEdgeConsent, setShowEdgeConsent] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [result, setResult] = useState<{
    url: string;
    filename: string;
    sha256: string;
    lineCount: number;
  } | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string>('');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const resultUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDefaultVoice(defaultVoiceId || voices[0]?.id || '');
    // Only reset the default when the dialog opens; user edits stay while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) setShowEdgeConsent(false);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    const previousActive = document.activeElement as HTMLElement | null;
    dialog?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      // While the Edge cloud-relay consent dialog is open, it owns focus and
      // Escape handling; closing the batch dialog underneath would lose the draft.
      if (showEdgeConsent) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialog) return;
      const focusable = dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === dialog)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previousActive?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, showEdgeConsent]);

  useEffect(() => {
    return () => {
      if (resultUrlRef.current) {
        URL.revokeObjectURL(resultUrlRef.current);
        resultUrlRef.current = null;
      }
    };
  }, []);

  const parsed = useMemo(() => parseBatchInput(rawInput), [rawInput]);
  const tooManyLines = parsed.lines.length > 200;
  const totalChars = useMemo(
    () => parsed.lines.reduce((sum, line) => sum + line.text.length, 0),
    [parsed.lines]
  );
  const previewLines = parsed.lines.slice(0, 4);

  if (!isOpen) return null;

  const selectableVoices = voices.length > 0
    ? voices
    : defaultVoice
      ? ([{ id: defaultVoice, name: defaultVoice } as Voice])
      : [];

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (e.target) e.target.value = '';
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!/\.(csv|tsv|txt|md|markdown)$/.test(lower)) {
      setError('Unsupported file type. Upload a .csv, .tsv, .txt or .md script.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('Script file exceeds the 2 MB limit. Split it into smaller batches.');
      return;
    }
    try {
      const text = await file.text();
      if (!text.trim()) {
        setError('The selected script file is empty.');
        return;
      }
      setRawInput(text);
      setError('');
      setResult(null);
      const base = file.name.replace(/\.(csv|tsv|txt|md|markdown)$/i, '') || 'voxforge-batch';
      setZipName(base);
      setUploadNotice(`Loaded ${file.name}`);
    } catch (err: any) {
      setError(err?.message || 'Failed to read the selected script file.');
    }
  };

  const triggerDownload = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const renderTargetsEdgeCloud = (): boolean => {
    for (const line of parsed.lines) {
      const resolvedId = (line.voice || line.speaker || defaultVoice || '').trim();
      if (!resolvedId) continue;
      const target = voices.find((voice) => voice.id === resolvedId);
      if (target?.engine_id === 'edge-tts') return true;
    }
    return false;
  };

  const executeRender = async () => {
    if (isRendering) return;
    setError('');
    setIsRendering(true);
    try {
      const download = await api.renderBatch({
        lines: parsed.lines,
        default_voice: defaultVoice || undefined,
        gap_ms: Math.max(0, Math.min(60000, Math.round(gapMs || 0))),
        include_srt: includeSrt,
        zip_name: zipName.trim() || 'voxforge-batch',
      });
      if (resultUrlRef.current) {
        URL.revokeObjectURL(resultUrlRef.current);
        resultUrlRef.current = null;
      }
      const url = URL.createObjectURL(download.blob);
      resultUrlRef.current = url;
      triggerDownload(url, download.filename);
      setResult({
        url,
        filename: download.filename,
        sha256: download.sha256,
        lineCount: download.lineCount || parsed.lines.length,
      });
    } catch (err: any) {
      setError(err?.message || 'Batch render failed. Check the server and try again.');
    } finally {
      setIsRendering(false);
    }
  };

  const handleRender = () => {
    if (isRendering) return;
    if (parsed.lines.length === 0) {
      setError('Paste or upload at least one script line before rendering.');
      return;
    }
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    if (tooManyLines) {
      setError('A batch can contain at most 200 lines. Split the script into smaller batches.');
      return;
    }
    if (totalChars > 200_000) {
      setError('Batch text exceeds the 200,000 character limit. Split it into smaller batches.');
      return;
    }
    if (renderTargetsEdgeCloud() && !hasEdgeCloudAcknowledgment()) {
      setShowEdgeConsent(true);
      return;
    }
    void executeRender();
  };

  const handleConfirmEdgeCloud = () => {
    try {
      window.localStorage.setItem(EDGE_TTS_CLOUD_ACK_KEY, 'true');
    } catch {
      // Private-mode / quota failures still allow this session to proceed.
    }
    setShowEdgeConsent(false);
    void executeRender();
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-md p-4 sm:p-6 overflow-y-auto focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Batch Render"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface border border-line-strong rounded-lg w-full max-w-2xl max-h-[90vh] flex flex-col shadow-xl overflow-hidden">
        <div className="p-4 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-lg bg-elevated border border-line text-content-muted">
              <FileArchive className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-content">Batch Render</h3>
              <p className="text-2xs text-content-secondary font-mono">
                CSV/TSV/script → named WAV clips + captions.srt in one ZIP
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Batch Render"
            className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1 vf-scroll">
          <div className="rounded-lg border border-line bg-well p-3 text-2xs font-mono text-content-secondary space-y-1">
            <p className="text-content">CSV columns (header required):</p>
            <p>
              <span className="text-content-secondary">id, voice, text, speed, pitch, language, instruct</span>{' '}
              — only <span className="text-content">text</span> is required. Plain text lines use the default voice.
            </p>
            <p className="text-content-muted">
              Output: audio/001-scene-01.wav … plus manifest.json (SHA-256 per clip) and captions.srt.
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="vox-batch-script" className="text-2xs font-semibold text-content-secondary">
                Script or CSV
              </label>
              <div className="flex items-center gap-2">
                {uploadNotice && <span className="text-2xs font-mono text-success">{uploadNotice}</span>}
                <button
                  type="button"
                  data-testid="batch-upload-button"
                  onClick={() => fileInputRef.current?.click()}
                  className="vf-btn h-7 px-2.5 text-2xs"
                >
                  <Upload className="w-3 h-3" />
                  <span>Upload file</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.tsv,.txt,.md,.markdown,text/csv,text/plain"
                  className="hidden"
                  data-testid="batch-file-input"
                  onChange={(e) => void handleFileUpload(e)}
                />
              </div>
            </div>
            <textarea
              id="vox-batch-script"
              data-testid="batch-script-input"
              value={rawInput}
              onChange={(e) => {
                setRawInput(e.target.value);
                setError('');
                setResult(null);
                if (resultUrlRef.current) {
                  URL.revokeObjectURL(resultUrlRef.current);
                  resultUrlRef.current = null;
                }
                setUploadNotice('');
              }}
              rows={7}
              placeholder={'id,voice,text\nscene-01,Aria,The harbor fog lifted before dawn.\nscene-02,Aria,By noon the bells were ringing.'}
              className="vf-input w-full p-3 text-xs font-mono resize-y leading-relaxed select-text"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-2xs font-mono text-content-muted">
              <span>
                {parsed.lines.length} line{parsed.lines.length === 1 ? '' : 's'} · {totalChars} chars
              </span>
              {tooManyLines && <span className="text-danger">Max 200 lines per batch</span>}
              {!tooManyLines && totalChars > 200_000 && (
                <span className="text-danger">Max 200,000 chars per batch</span>
              )}
            </div>
            {parsed.error && <div className="text-2xs text-danger font-mono">{parsed.error}</div>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="vox-batch-voice" className="block text-2xs font-semibold text-content-secondary mb-1">
                Default voice (for lines without a voice)
              </label>
              <select
                id="vox-batch-voice"
                value={defaultVoice}
                onChange={(e) => setDefaultVoice(e.target.value)}
                className="vf-input w-full h-9 px-2.5 text-xs"
              >
                {selectableVoices.map((voice) => (
                  <option key={voice.id} value={voice.id}>
                    {voice.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="vox-batch-zip-name" className="block text-2xs font-semibold text-content-secondary mb-1">
                Output ZIP name
              </label>
              <input
                id="vox-batch-zip-name"
                type="text"
                value={zipName}
                onChange={(e) => setZipName(e.target.value)}
                placeholder="voxforge-batch"
                className="vf-input w-full h-9 px-3 text-xs"
              />
            </div>
            <div>
              <label htmlFor="vox-batch-gap" className="block text-2xs font-semibold text-content-secondary mb-1">
                SRT cue gap (ms)
              </label>
              <input
                id="vox-batch-gap"
                type="number"
                min={0}
                max={60000}
                step={50}
                value={gapMs}
                onChange={(e) => setGapMs(Number(e.target.value) || 0)}
                className="vf-input w-full h-9 px-3 text-xs font-mono vf-tnum"
              />
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 h-9 px-3 rounded-lg border border-line bg-surface text-xs text-content-secondary cursor-pointer w-full">
                <input
                  type="checkbox"
                  checked={includeSrt}
                  onChange={(e) => setIncludeSrt(e.target.checked)}
                  className="accent-current"
                />
                <span>Include captions.srt</span>
              </label>
            </div>
          </div>

          {previewLines.length > 0 && (
            <div className="rounded-lg border border-line bg-surface p-2.5 space-y-1 text-2xs font-mono">
              <div className="text-content-secondary">Preview</div>
              {previewLines.map((line, idx) => (
                <div key={idx} className="flex gap-2 text-content-muted">
                  <span className="text-content-secondary shrink-0">{String(idx + 1).padStart(3, '0')}</span>
                  <span className="truncate">
                    {line.voice ? `[${line.voice}] ` : ''}
                    {line.text}
                  </span>
                </div>
              ))}
              {parsed.lines.length > previewLines.length && (
                <div className="text-content-muted">…and {parsed.lines.length - previewLines.length} more</div>
              )}
            </div>
          )}

          {result && (
            <div
              data-testid="batch-render-result"
              className="rounded-lg border border-success/30 bg-success/5 p-3 text-2xs font-mono space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-success">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>
                    Rendered {result.lineCount} line{result.lineCount === 1 ? '' : 's'} → {result.filename}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => triggerDownload(result.url, result.filename)}
                  className="vf-btn h-7 px-2.5 text-2xs"
                >
                  <Download className="w-3 h-3" />
                  <span>Download again</span>
                </button>
              </div>
              {result.sha256 && (
                <div className="text-content-muted break-all">SHA-256: {result.sha256}</div>
              )}
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="px-3 py-2 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="p-4 border-t border-line bg-ink-900 shrink-0 flex items-center justify-end gap-2.5">
          <button type="button" onClick={onClose} className="vf-btn h-8 px-3 text-xs">
            Close
          </button>
          <button
            type="button"
            data-testid="batch-render-button"
            onClick={handleRender}
            disabled={
              isRendering ||
              parsed.lines.length === 0 ||
              !defaultVoice ||
              tooManyLines ||
              totalChars > 200_000 ||
              Boolean(parsed.error)
            }
            className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
          >
            {isRendering ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Rendering batch…</span>
              </>
            ) : (
              <>
                <FileArchive className="w-3.5 h-3.5" />
                <span>Render ZIP + SRT</span>
              </>
            )}
          </button>
        </div>
      </div>

      <ConsentModal
        open={showEdgeConsent}
        eyebrow="Cloud engine disclosure"
        title="Edge-TTS sends text to Microsoft"
        icon={<Globe className="w-4 h-4" />}
        confirmLabel="I understand, render batch"
        checkboxLabel="I understand that Edge-TTS sends my text over the internet to the Microsoft Edge online speech relay and is not an offline or private local engine."
        onClose={() => setShowEdgeConsent(false)}
        onConfirm={handleConfirmEdgeCloud}
        testId="edge-tts-cloud-modal"
      >
        <div className="space-y-2.5">
          <p>
            At least one line in this batch uses the{' '}
            <span className="font-semibold text-content">Microsoft Edge Cloud Relay</span>, not a
            local model. VoxForge streams those lines to Microsoft's online neural speech service
            and receives synthesized audio back.
          </p>
          <ul className="rounded-md bg-well border border-line p-2.5 space-y-1.5 text-2xs">
            <li>• Text leaves this device; do not send confidential or regulated content.</li>
            <li>• Requires an active internet connection and is unavailable offline.</li>
            <li>• Use is subject to Microsoft's applicable service terms and availability.</li>
            <li>• Choose a local engine such as Piper or Kokoro for offline, private synthesis.</li>
          </ul>
          <p>
            Your acknowledgment is stored locally in this browser so you are not prompted on
            every render. Clear site data to show this warning again.
          </p>
        </div>
      </ConsentModal>
    </div>
  );
};
