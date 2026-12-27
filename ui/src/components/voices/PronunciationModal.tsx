import React, { useState, useEffect, useRef } from 'react';
import { X, BookA, Plus, Trash2, CheckCircle2, RefreshCw, Upload, Download, Copy, AlertCircle } from 'lucide-react';
import { api } from '../../services/api';
import { StudioSelect, StudioSwitch } from '../common/StudioControls';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface PronunciationModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface DictionaryEntry {
  term: string;
  replacement: string;
  note?: string;
}

export const PronunciationModal: React.FC<PronunciationModalProps> = ({ isOpen, onClose }) => {
  const [entries, setEntries] = useState<DictionaryEntry[]>([]);
  const [term, setTerm] = useState('');
  const [replacement, setReplacement] = useState('');
  const [note, setNote] = useState('');
  const [testText, setTestText] = useState('Run this SQL query etc.');
  const [testResult, setTestResult] = useState('');
  const [testError, setTestError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [statusError, setStatusError] = useState('');
  const [importText, setImportText] = useState('');
  const [importFormat, setImportFormat] = useState<'pls' | 'json'>('pls');
  const [importReplace, setImportReplace] = useState(false);
  const [ioStatus, setIoStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [ioBusy, setIoBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const loadEntries = async () => {
    try {
      const res = await api.getDictionary();
      setEntries(res.entries || []);
    } catch (err: any) {
      console.warn('Failed to load pronunciation lexicon from server; showing built-in defaults.', err);
      setIoStatus({
        text: `Could not load saved lexicon (${err?.message || 'server unavailable'}) — showing built-in defaults.`,
        error: true,
      });
      // Fallback local defaults
      setEntries([
        { term: 'SQL', replacement: 'Sequel', note: 'Standard database query language' },
        { term: 'etc.', replacement: 'et cetera', note: 'Latin abbreviation' },
        { term: 'Dr.', replacement: 'Doctor', note: 'Title abbreviation' },
      ]);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadEntries();
    }
  }, [isOpen]);

  // Dismiss with Escape: every other modal in the app closes that way, and a
  // dialog with no keyboard close traps keyboard-only users.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!term.trim() || !replacement.trim()) return;

    try {
      setSaving(true);
      const newEntry = { term: term.trim(), replacement: replacement.trim(), note: note.trim() || undefined };
      await api.upsertDictionary(newEntry);
      setEntries((prev) => [newEntry, ...prev.filter((item) => item.term !== newEntry.term)]);
      setTerm('');
      setReplacement('');
      setNote('');
      setStatusError('');
      setStatusMsg(`Added "${newEntry.term}"`);
      setTimeout(() => setStatusMsg(''), 2500);
    } catch (err: any) {
      // A blocking alert() hid the form and stole focus; report inline instead.
      setStatusMsg('');
      setStatusError(`Failed to save entry: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (targetTerm: string) => {
    try {
      await api.deleteDictionary(targetTerm);
      setEntries((prev) => prev.filter((item) => item.term !== targetTerm));
    } catch (err: any) {
      setStatusMsg('');
      setStatusError(`Failed to delete "${targetTerm}": ${err.message}`);
    }
  };

  const handleTestApply = async () => {
    if (!testText.trim()) return;
    setTestError(null);
    try {
      const res = await api.applyPronunciation(testText);
      setTestResult(res.processed);
    } catch (err: any) {
      // Surface the failure rather than silently presenting a client-side regex guess
      // as if it were the server's normalized output.
      console.error('Pronunciation preview request failed', err);
      setTestError(err?.message || 'Pronunciation service unavailable');
      // Escape regex metacharacters so a term like "C++", "etc." or "(sic)" cannot
      // throw a SyntaxError and abort the whole approximation mid-loop.
      let simulated = testText;
      for (const item of entries) {
        const escaped = item.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        simulated = simulated.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), item.replacement);
      }
      setTestResult(simulated);
    }
  };

  const handleImportFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size === 0) {
      setIoStatus({ text: `${file.name} is empty`, error: true });
      event.target.value = '';
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setIoStatus({ text: `${file.name} exceeds the 5MB lexicon limit`, error: true });
      event.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (!text.trim()) {
        setIoStatus({ text: `${file.name} contains no lexicon content`, error: true });
        return;
      }
      setImportText(text);
      setImportFormat(/\.json$/i.test(file.name) ? 'json' : 'pls');
      setIoStatus({ text: `Loaded ${file.name}`, error: false });
    };
    reader.onerror = () => setIoStatus({ text: `Could not read ${file.name}`, error: true });
    reader.onabort = () => setIoStatus({ text: `Reading ${file.name} was cancelled`, error: true });
    reader.readAsText(file);
    event.target.value = '';
  };

  const handleImport = async () => {
    if (!importText.trim()) {
      setIoStatus({ text: 'Paste a lexicon or choose a file first', error: true });
      return;
    }
    try {
      setIoBusy(true);
      const res = await api.importLexicon({
        format: importFormat,
        content: importText,
        replace: importReplace,
      });
      await loadEntries();
      setImportText('');
      setIoStatus({
        text: `Imported ${res.imported} ${res.imported === 1 ? 'entry' : 'entries'} (${res.replaced ? 'replaced' : 'merged'}) — ${res.total_entries} total`,
        error: false,
      });
    } catch (err: any) {
      setIoStatus({ text: err?.message || 'Import failed', error: true });
    } finally {
      setIoBusy(false);
    }
  };

  const handleExport = async (format: 'pls' | 'json') => {
    try {
      setIoBusy(true);
      const content = await api.exportLexicon(format);
      const type = format === 'pls' ? 'application/pls+xml' : 'application/json';
      const blob = new Blob([content], { type });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `voxforge-lexicon.${format}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setIoStatus({ text: `Exported ${entries.length} entries as ${format.toUpperCase()}`, error: false });
    } catch (err: any) {
      setIoStatus({ text: err?.message || 'Export failed', error: true });
    } finally {
      setIoBusy(false);
    }
  };

  const handleCopy = async () => {
    try {
      const content = await api.exportLexicon('pls');
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable in this context');
      }
      await navigator.clipboard.writeText(content);
      setIoStatus({ text: 'Lexicon PLS copied to clipboard', error: false });
    } catch (err: any) {
      console.warn('Failed to copy lexicon to clipboard:', err);
      setIoStatus({
        text: `Copy failed: ${err?.message || 'Clipboard unavailable in this context'}. Use Export instead.`,
        error: true,
      });
    }
  };

  if (!isOpen) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-ink-1000/80 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vf-pronunciation-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface border border-line rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col font-mono text-xs overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-5 py-4 border-b border-line bg-well flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-md bg-elevated border border-line text-content-secondary">
              <BookA className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-content tracking-tight flex items-center space-x-2" id="vf-pronunciation-title">
                <span>Pronunciation lexicon</span>
                  <span className="vf-chip text-2xs font-mono">{entries.length} entries</span>
              </h2>
                <p className="text-2xs text-content-secondary font-sans">
                Whole-word boundary regex substitutions and phonetic respellings across all speech engines
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pronunciation lexicon"
            className="vf-icon-btn h-8 w-8 text-content-muted hover:text-content"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 vf-scroll">
          {/* Add Entry Form */}
          <form onSubmit={handleAdd} className="p-4 rounded-lg bg-well border border-line space-y-3">
            <div className="text-2xs uppercase tracking-wider text-content-secondary font-semibold flex items-center justify-between">
              <span>Add pronunciation rule</span>
              {statusMsg && <span className="text-success normal-case">{statusMsg}</span>}
              {statusError && <span className="text-danger normal-case" role="alert">{statusError}</span>}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label htmlFor="vf-lex-term" className="text-2xs text-content-secondary block mb-1">Original Term / Word</label>
                <input
                  id="vf-lex-term"
                  type="text"
                  value={term}
                  onChange={(e) => setTerm(e.target.value)}
                  placeholder="e.g. SQL, Dr., epazote"
                  className="vf-input h-8 px-3 text-content"
                  required
                />
              </div>
              <div>
                <label htmlFor="vf-lex-replacement" className="text-2xs text-content-secondary block mb-1">Pronounce As (Respelling)</label>
                <input
                  id="vf-lex-replacement"
                  type="text"
                  value={replacement}
                  onChange={(e) => setReplacement(e.target.value)}
                  placeholder="e.g. Sequel, Doctor"
                  className="vf-input h-8 px-3 text-content"
                  required
                />
              </div>
            </div>
            <div>
              <label htmlFor="vf-lex-note" className="text-2xs text-content-secondary block mb-1">Optional Note / Language Scope</label>
              <div className="flex items-center space-x-2">
                <input
                  id="vf-lex-note"
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="e.g. Acronym / medical term"
                  className="vf-input h-8 px-3 text-content flex-1"
                />
                <button
                  type="submit"
                  disabled={saving || !term.trim() || !replacement.trim()}
                  className="vf-btn vf-btn-primary h-8 px-3 shrink-0"
                >
                  <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>Save rule</span>
                </button>
              </div>
            </div>
          </form>

          {/* Import / Export Lexicon */}
          <div className="p-4 rounded-lg bg-well border border-line space-y-3">
            <div className="flex items-center justify-between text-2xs tracking-wider text-content-secondary font-bold">
              <span>Import / export lexicon</span>
              <div className="flex items-center space-x-2 normal-case">
                <button
                  type="button"
                  onClick={() => handleExport('pls')}
                  disabled={ioBusy}
                  className="flex items-center space-x-1 text-2xs text-content-secondary hover:text-content disabled:opacity-50 transition-colors"
                  title="Download the lexicon as a W3C PLS (XML) document"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>PLS</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleExport('json')}
                  disabled={ioBusy}
                  className="flex items-center space-x-1 text-2xs text-content-secondary hover:text-content disabled:opacity-50 transition-colors"
                  title="Download the lexicon as JSON"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>JSON</span>
                </button>
                <button
                  type="button"
                  onClick={handleCopy}
                  disabled={ioBusy}
                  className="flex items-center space-x-1 text-2xs text-content-secondary hover:text-content disabled:opacity-50 transition-colors"
                  title="Copy the PLS lexicon to the clipboard"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy</span>
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".pls,.xml,.json,application/pls+xml,application/xml,application/json"
                onChange={handleImportFile}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="vf-btn h-7 px-2.5"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Choose file</span>
              </button>
              <StudioSelect
                aria-label="Lexicon format"
                size="sm"
                searchable={false}
                value={importFormat}
                onChange={(v) => setImportFormat(v as 'pls' | 'json')}
                className="w-28"
                options={[
                  { value: 'pls', label: 'PLS (XML)' },
                  { value: 'json', label: 'JSON' },
                ]}
              />
              <StudioSwitch
                size="sm"
                checked={importReplace}
                onChange={setImportReplace}
                label="Replace all entries"
              />
            </div>
            <textarea
              aria-label="Lexicon import content"
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder="Paste a PLS (W3C pronunciation lexicon) or JSON lexicon here…"
              rows={3}
              className="vf-input w-full h-auto p-3 text-2xs resize-y"
            />
            <div className="flex items-center justify-between gap-3">
              {ioStatus ? (
                <span className={`text-2xs ${ioStatus.error ? 'text-danger' : 'text-success'}`}>
                  {ioStatus.text}
                </span>
              ) : (
                <span className="text-2xs text-content-muted">
                  Accepts PLS XML lexemes or a JSON array of entries.
                </span>
              )}
              <button
                type="button"
                onClick={handleImport}
                disabled={ioBusy || !importText.trim()}
                className="vf-btn h-7 px-3 disabled:opacity-50 shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Import</span>
              </button>
            </div>
          </div>

          {/* Live Tester */}
          <div className="p-4 rounded-lg bg-well border border-line space-y-3">
            <div className="flex items-center justify-between text-2xs uppercase tracking-wider text-content-secondary font-semibold">
              <span>Interactive rule tester</span>
              <button
                type="button"
                onClick={handleTestApply}
                className="vf-btn h-6 px-2 text-2xs"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Simulate normalization</span>
              </button>
            </div>
            <input
              aria-label="Test sentence for pronunciation normalization"
              type="text"
              value={testText}
              onChange={(e) => setTestText(e.target.value)}
              placeholder="Type test sentence here..."
              className="vf-input w-full h-8 px-3 text-content"
            />
            {testError && (
              <div className="p-2.5 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs flex items-start space-x-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>Server preview failed ({testError}); showing a local approximation.</span>
              </div>
            )}
            {testResult && (
              <div className="p-2.5 rounded-md bg-surface-2 border border-line text-content text-xs flex items-start space-x-2">
                <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />
                <div>
                  <span className="text-2xs text-content-secondary block">Normalized output for TTS:</span>
                  <span className="font-semibold text-content">{testResult}</span>
                </div>
              </div>
            )}
          </div>

          {/* Lexicon Table */}
          <div className="space-y-2">
            <span className="text-2xs uppercase tracking-wider text-content-muted block">
              Active dictionary entries ({entries.length})
            </span>
              <div className="border border-line rounded-lg overflow-hidden bg-well divide-y divide-line max-h-56 overflow-y-auto vf-scroll">
              {entries.length === 0 ? (
                <div className="p-6 text-center text-content-muted">No dictionary entries found.</div>
              ) : (
                entries.map((item) => (
                  <div
                    key={item.term}
                    className="p-3 flex items-center justify-between hover:bg-surface-2 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center space-x-2">
                        <span className="font-semibold text-content">{item.term}</span>
                          <span className="text-content-muted">→</span>
                        <span className="text-content font-semibold">{item.replacement}</span>
                      </div>
                        {item.note && <p className="text-2xs text-content-muted truncate mt-0.5">{item.note}</p>}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDelete(item.term)}
                      aria-label={`Delete rule for ${item.term}`}
                      className="p-1 rounded text-content-muted hover:text-danger hover:bg-danger/10 transition-colors ml-2"
                      title="Delete rule"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-line bg-well flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="vf-btn h-7 px-3"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
