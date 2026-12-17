import React, { useEffect, useRef, useState } from 'react';
import { X, BookOpen, FileText, Upload, Sparkles, Clock, Hash, CheckCircle2, ArrowRight, Copy } from 'lucide-react';
import { api, isAbortError } from '../../services/api';

interface ManuscriptModalProps {
  isOpen: boolean;
  onClose: () => void;
  onLoadChapter: (text: string, title: string) => void;
}

interface ParsedChapter {
  index: number;
  title: string;
  text: string;
  voice_id?: string;
  speed?: number;
  content_hash?: string;
  sha256_hash?: string;
  word_count: number;
  estimated_duration_minutes: number;
}

interface ManuscriptResult {
  title: string;
  total_chapters: number;
  total_words: number;
  estimated_duration_minutes: number;
  chapters: ParsedChapter[];
}

export const ManuscriptModal: React.FC<ManuscriptModalProps> = ({ isOpen, onClose, onLoadChapter }) => {
  const [text, setText] = useState<string>('');
  const [maxWords, setMaxWords] = useState<number>(1000);
  const [parsing, setParsing] = useState<boolean>(false);
  const [result, setResult] = useState<ManuscriptResult | null>(null);
  const [error, setError] = useState<string>('');
  const [copiedHash, setCopiedHash] = useState<string>('');
  const [isReadingFile, setIsReadingFile] = useState<boolean>(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const parseAbortRef = useRef<AbortController | null>(null);
  const parseSeqRef = useRef<number>(0);
  const uploadSeqRef = useRef<number>(0);
  const fileReaderRef = useRef<FileReader | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      parseAbortRef.current?.abort();
      parseAbortRef.current = null;
      fileReaderRef.current?.abort();
      fileReaderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (isOpen) return;
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    parseSeqRef.current += 1;
    uploadSeqRef.current += 1;
    fileReaderRef.current?.abort();
    fileReaderRef.current = null;
    setParsing(false);
    setIsReadingFile(false);
  }, [isOpen]);

  const closeModal = () => {
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    parseSeqRef.current += 1;
    uploadSeqRef.current += 1;
    fileReaderRef.current?.abort();
    fileReaderRef.current = null;
    setParsing(false);
    setIsReadingFile(false);
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    const previousActive = document.activeElement as HTMLElement | null;
    dialog?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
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
  }, [isOpen]);

  if (!isOpen) return null;

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const allowedExts = ['.md', '.markdown', '.txt'];
    const lowerName = file.name.toLowerCase();
    const ext = lowerName.slice(lowerName.lastIndexOf('.'));
    if (!allowedExts.includes(ext)) {
      setError('Unsupported file type. Upload a .md, .markdown or .txt file.');
      return;
    }
    if (file.size === 0) {
      setError('The selected file is empty.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('Manuscript file exceeds the 5MB limit.');
      return;
    }
    setError('');
    const token = uploadSeqRef.current + 1;
    uploadSeqRef.current = token;
    fileReaderRef.current?.abort();
    setIsReadingFile(true);
    const reader = new FileReader();
    fileReaderRef.current = reader;
    try {
      const content = await new Promise<string>((resolve, reject) => {
        reader.onload = () => {
          if (typeof reader.result === 'string') resolve(reader.result);
          else reject(new Error('File did not decode as text.'));
        };
        reader.onerror = () => reject(reader.error || new Error('Failed to read the selected file.'));
        reader.onabort = () => reject(new DOMException('File read aborted', 'AbortError'));
        reader.readAsText(file);
      });
      if (!mountedRef.current || uploadSeqRef.current !== token) return;
      if (!content.trim()) {
        setError('The selected file contains no manuscript text.');
        return;
      }
      setText(content);
      setResult(null);
    } catch (err: any) {
      if (isAbortError(err) || !mountedRef.current || uploadSeqRef.current !== token) return;
      setError(err?.message || 'Failed to read the selected file.');
    } finally {
      if (fileReaderRef.current === reader) fileReaderRef.current = null;
      if (mountedRef.current && uploadSeqRef.current === token) setIsReadingFile(false);
    }
  };

  const handleParse = async () => {
    if (!text.trim()) {
      setError('Please provide manuscript text or upload a markdown file.');
      return;
    }
    if (parsing || isReadingFile) return;
    parseAbortRef.current?.abort();
    const controller = new AbortController();
    parseAbortRef.current = controller;
    const seq = parseSeqRef.current + 1;
    parseSeqRef.current = seq;
    setError('');
    setParsing(true);
    try {
      const res = await api.parseManuscript({
        manuscript_text: text,
        max_words_per_chapter: maxWords > 0 ? maxWords : 1000,
        signal: controller.signal,
      });
      if (controller.signal.aborted || !mountedRef.current || parseSeqRef.current !== seq) return;
      const chapters: ParsedChapter[] = (res.chapters || []).map((ch: any) => {
        const words = ch.word_count ?? (ch.text ? ch.text.split(/\s+/).filter(Boolean).length : 0);
        const duration = ch.estimated_duration_minutes ?? (words / 150.0);
        return {
          ...ch,
          word_count: words,
          estimated_duration_minutes: duration,
          content_hash: ch.content_hash || ch.sha256_hash || '',
        };
      });
      setResult({
        ...res,
        total_words: res.total_words ?? chapters.reduce((acc, c) => acc + (c.word_count || 0), 0),
        total_chapters: res.total_chapters ?? chapters.length,
        estimated_duration_minutes: res.estimated_duration_minutes ?? chapters.reduce((acc, c) => acc + (c.estimated_duration_minutes || 0), 0),
        chapters,
      });
    } catch (err: any) {
      if (isAbortError(err) || controller.signal.aborted || !mountedRef.current || parseSeqRef.current !== seq) return;
      setError(err?.message || 'Failed to parse manuscript');
    } finally {
      if (parseAbortRef.current === controller) parseAbortRef.current = null;
      if (mountedRef.current && parseSeqRef.current === seq) setParsing(false);
    }
  };

  const handleLoadChapter = (chapter: ParsedChapter) => {
    onLoadChapter(chapter.text, chapter.title);
    closeModal();
  };

  const handleCopyJson = async () => {
    if (!result) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(JSON.stringify(result, null, 2));
      if (!mountedRef.current) return;
      setCopiedHash('manifest');
      setTimeout(() => {
        if (mountedRef.current) setCopiedHash('');
      }, 2000);
    } catch (err: any) {
      if (!mountedRef.current) return;
      setError(`Copy failed: ${err?.message || 'clipboard unavailable'}. Select and copy manually.`);
    }
  };

  const sampleMarkdown = `# The Chrono Engine
## Chapter 1: The First Spark
The laboratory smelled of ozone and ancient copper. Doctor Aris adjusted the calibrated frequency dial, listening intently as the harmonic oscillators began their rhythmic drone. "Once the carrier wave locks onto the temporal resonance," he whispered, "the vocal pattern will transcend chronological barriers."

## Chapter 2: The Echo in the Wire
Across the glass observation pane, the audio visualizer oscillated with eerie symmetry. The speaker's voice emerged through the monitors—not as a synthesized imitation, but as an absolute acoustic mirror of the original speaker, resonant and full of natural human cadence.`;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-md p-4 sm:p-6 overflow-y-auto focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Manuscript import"
    >
      <div className="relative w-full max-w-4xl max-h-[90vh] bg-ink-900 border border-line rounded-xl shadow-2xl flex flex-col overflow-hidden text-content-secondary">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-line flex items-center justify-between bg-surface-2">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-lg bg-success/10 border border-success/20 text-success">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-semibold text-content tracking-wide flex items-center gap-2">
                Audiobook Manuscript Ingestion
                <span className="text-2xs font-mono px-2 py-0.5 rounded bg-success/20 text-success border border-success/30">
                  Chapter Parser
                </span>
              </h2>
                <p className="text-xs text-content-secondary">
                Parse long-form markdown books into chapters with word counts, duration telemetry, and studio batching.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeModal}
            aria-label="Close manuscript import"
            className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-raised transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-5 flex-1">
          {error && (
            <div className="p-3 bg-danger/10 border border-danger/30 rounded-lg text-danger text-xs font-mono">
              {error}
            </div>
          )}

          {/* Text Area & Input Controls */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-content-secondary flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-success" />
                Manuscript Markdown or Prose:
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setText(sampleMarkdown)}
                  className="text-2xs font-mono text-success hover:text-success hover:underline"
                >
                  Load Sample
                </button>
                  <label className="cursor-pointer text-2xs font-mono flex items-center gap-1 text-info hover:text-info bg-info/10 border border-info/30 px-2 py-0.5 rounded">
                  <Upload className="w-3 h-3" />
                  <span>Upload .md/.txt</span>
                  <input
                    type="file"
                    accept=".md,.txt,.markdown"
                    aria-label="Choose manuscript file"
                    className="hidden"
                    onChange={(e) => {
                      void handleFileUpload(e);
                      if (e.target) e.target.value = '';
                    }}
                  />
                </label>
              </div>
            </div>

            <textarea
              rows={8}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="# Book Title&#10;&#10;## Chapter 1: The Beginning&#10;Paste your full manuscript here. Headers (# or ##) define chapter boundaries. Paragraphs are automatically chunked if headers are absent."
              className="w-full bg-surface-2 border border-line rounded-lg p-3 text-xs font-mono text-content-secondary placeholder-content-muted focus:outline-none focus:border-success/50 resize-y"
            />

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2 text-xs text-content-secondary">
                <span>Chunk threshold (words/chapter):</span>
                <input
                  type="number"
                  min={100}
                  max={5000}
                  step={100}
                  value={maxWords}
                  onChange={(e) => setMaxWords(parseInt(e.target.value) || 1000)}
                  className="w-20 bg-surface-2 border border-line rounded px-2 py-1 text-xs font-mono text-content text-right focus:outline-none focus:border-success/50"
                />
              </div>

              <button
                type="button"
                onClick={handleParse}
                disabled={parsing || isReadingFile || !text.trim()}
                className="flex items-center space-x-1.5 px-4 py-2 rounded-lg bg-success hover:bg-success disabled:opacity-50 text-content text-xs font-semibold shadow-md transition-all"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>
                  {parsing
                    ? 'Parsing Manuscript...'
                    : isReadingFile
                    ? 'Reading File...'
                    : 'Parse & Analyze Chapters'}
                </span>
              </button>
            </div>
          </div>

          {/* Parsed Results Overview */}
          {result && (
            <div className="space-y-4 pt-2 border-t border-line">
              <div className="p-4 bg-surface-2 rounded-xl border border-line space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-content-secondary">Title:</span>
                    <span className="text-sm font-semibold text-content">{result.title}</span>
                  </div>
                  <button
                    onClick={handleCopyJson}
                    className="flex items-center gap-1 text-2xs font-mono text-content-secondary hover:text-content bg-ink-900 px-2 py-1 rounded border border-line"
                  >
                    {copiedHash === 'manifest' ? (
                      <>
                        <CheckCircle2 className="w-3 h-3 text-success" />
                        <span className="text-success">Copied JSON!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Export Manifest JSON</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-3 text-center">
                  <div className="p-2.5 rounded-lg bg-ink-900 border border-line">
                    <div className="text-2xs text-content-secondary font-mono">Chapters</div>
                    <div className="text-lg font-bold text-success font-mono">{result.total_chapters}</div>
                  </div>
                    <div className="p-2.5 rounded-lg bg-ink-900 border border-line">
                      <div className="text-2xs text-content-secondary font-mono">Total Words</div>
                    <div className="text-lg font-bold text-info font-mono">{result.total_words.toLocaleString()}</div>
                  </div>
                    <div className="p-2.5 rounded-lg bg-ink-900 border border-line">
                      <div className="text-2xs text-content-secondary font-mono">Est. Audio Time</div>
                    <div className="text-lg font-bold text-brand font-mono">
                      {result.estimated_duration_minutes.toFixed(1)}m
                    </div>
                  </div>
                </div>
              </div>

              {/* Chapter Cards List */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-content-secondary tracking-wider">
                  Detected Chapters ({result.chapters.length})
                </h3>

                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {result.chapters.map((ch) => (
                    <div
                      key={ch.index}
                      className="p-3 bg-surface-2 hover:bg-raised border border-line rounded-lg transition-colors flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-ink-900 text-success border border-line">
                            #{ch.index}
                          </span>
                          <span className="text-xs font-semibold text-content truncate">{ch.title}</span>
                        </div>
                          <div className="flex items-center gap-3 text-2xs text-content-secondary font-mono mt-1">
                          <span className="flex items-center gap-1">
                            <Hash className="w-3 h-3 text-content-muted" />
                            {ch.word_count} words
                          </span>
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3 text-brand" />
                            ~{ch.estimated_duration_minutes.toFixed(1)} min
                          </span>
                          <span
                          className="text-2xs text-content-muted truncate max-w-[120px]"
                            title={ch.content_hash || ch.sha256_hash || ''}
                          >
                            {(ch.content_hash || ch.sha256_hash || '').substring(0, 10)}...
                          </span>
                        </div>
                      </div>

                      <button
                        onClick={() => handleLoadChapter(ch)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-success/10 hover:bg-success/20 text-success border border-success/30 text-xs font-mono font-medium transition-all shrink-0"
                      >
                        <span>Load to Studio</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-line bg-ink-900 flex justify-end">
          <button
            type="button"
            onClick={closeModal}
            className="px-4 py-1.5 rounded-lg bg-raised hover:bg-line text-content-secondary text-xs font-medium transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
