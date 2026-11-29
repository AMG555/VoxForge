import React, { useState, useEffect } from 'react';
import { X, BookA, Plus, Trash2, CheckCircle2, Sparkles } from 'lucide-react';
import { api } from '../../services/api';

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
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  const loadEntries = async () => {
    try {
      const res = await api.getDictionary();
      setEntries(res.entries || []);
    } catch {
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
      setStatusMsg(`Added "${newEntry.term}"`);
      setTimeout(() => setStatusMsg(''), 2500);
    } catch (err: any) {
      alert(`Failed to save entry: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (targetTerm: string) => {
    try {
      await api.deleteDictionary(targetTerm);
      setEntries((prev) => prev.filter((item) => item.term !== targetTerm));
    } catch (err: any) {
      alert(`Failed to delete entry: ${err.message}`);
    }
  };

  const handleTestApply = async () => {
    if (!testText.trim()) return;
    try {
      const res = await api.applyPronunciation(testText);
      setTestResult(res.processed);
    } catch {
      let simulated = testText;
      for (const item of entries) {
        const re = new RegExp(`\\b${item.term}\\b`, 'gi');
        simulated = simulated.replace(re, item.replacement);
      }
      setTestResult(simulated);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-ink-1000/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col font-mono text-xs overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-6 py-4 border-b border-line bg-ink-900 flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-xl bg-brand/10 border border-brand/30 text-brand">
              <BookA className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-content tracking-tight flex items-center space-x-2">
                <span>Pronunciation Lexicon</span>
                  <span className="px-2 py-0.5 rounded-full text-2xs bg-brand/20 text-brand border border-brand/40">
                  {entries.length} Entries
                </span>
              </h2>
                <p className="text-2xs text-content-secondary font-sans">
                Whole-word boundary regex substitutions and phonetic respellings across all speech engines
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-content-secondary hover:text-content hover:bg-elevated transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Add Entry Form */}
          <form onSubmit={handleAdd} className="p-4 rounded-xl bg-app border border-line space-y-3">
            <div className="text-2xs tracking-wider text-brand font-bold flex items-center justify-between">
              <span>Add Pronunciation Rule</span>
              {statusMsg && <span className="text-success normal-case">{statusMsg}</span>}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-2xs text-content-secondary block mb-1">Original Term / Word</label>
                <input
                  type="text"
                  value={term}
                  onChange={(e) => setTerm(e.target.value)}
                  placeholder="e.g. SQL, Dr., epazote"
                  className="w-full bg-surface border border-line rounded-lg px-3 py-1.5 text-content placeholder-content-muted focus:border-brand focus:outline-none"
                  required
                />
              </div>
              <div>
                <label className="text-2xs text-content-secondary block mb-1">Pronounce As (Respelling)</label>
                <input
                  type="text"
                  value={replacement}
                  onChange={(e) => setReplacement(e.target.value)}
                  placeholder="e.g. Sequel, Doctor"
                  className="w-full bg-surface border border-line rounded-lg px-3 py-1.5 text-content placeholder-content-muted focus:border-brand focus:outline-none"
                  required
                />
              </div>
            </div>
            <div>
              <label className="text-2xs text-content-secondary block mb-1">Optional Note / Language Scope</label>
              <div className="flex items-center space-x-2">
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="e.g. Acronym / medical term"
                  className="flex-1 bg-surface border border-line rounded-lg px-3 py-1.5 text-content placeholder-content-muted focus:border-brand focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={saving || !term.trim() || !replacement.trim()}
                  className="px-4 py-1.5 rounded-lg bg-brand hover:bg-brand disabled:opacity-50 text-ink-1000 font-bold flex items-center space-x-1.5 transition-colors shrink-0"
                >
                  <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>Save Rule</span>
                </button>
              </div>
            </div>
          </form>

          {/* Live Tester */}
          <div className="p-4 rounded-xl bg-app border border-line space-y-3">
            <div className="flex items-center justify-between text-2xs tracking-wider text-info font-bold">
              <span>Interactive Rule Tester</span>
              <button
                type="button"
                onClick={handleTestApply}
                className="flex items-center space-x-1 text-2xs text-brand hover:text-brand normal-case"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Simulate Normalization</span>
              </button>
            </div>
            <input
              type="text"
              value={testText}
              onChange={(e) => setTestText(e.target.value)}
              placeholder="Type test sentence here..."
              className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-content placeholder-content-muted focus:border-info focus:outline-none"
            />
            {testResult && (
              <div className="p-2.5 rounded-lg bg-surface-2 border border-info/40 text-info text-xs flex items-start space-x-2">
                <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />
                <div>
                  <span className="text-2xs text-content-secondary block">Normalized Output for TTS:</span>
                  <span className="font-semibold text-content">{testResult}</span>
                </div>
              </div>
            )}
          </div>

          {/* Lexicon Table */}
          <div className="space-y-2">
            <span className="text-2xs tracking-wider text-content-secondary block">
              Active Dictionary Entries ({entries.length})
            </span>
              <div className="border border-line rounded-xl overflow-hidden bg-app divide-y divide-line max-h-56 overflow-y-auto">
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
                        <span className="font-bold text-content">{item.term}</span>
                          <span className="text-content-muted">→</span>
                        <span className="text-brand font-semibold">{item.replacement}</span>
                      </div>
                        {item.note && <p className="text-2xs text-content-muted truncate mt-0.5">{item.note}</p>}
                    </div>
                    <button
                      onClick={() => handleDelete(item.term)}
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
        <div className="px-6 py-3 border-t border-line bg-ink-900 flex items-center justify-end shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-elevated hover:bg-line text-content transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
