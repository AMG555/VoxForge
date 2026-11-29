import React, { useMemo, useState } from 'react';
import { Languages, Search, Globe2 } from 'lucide-react';
import {
  ALL_646_LANGUAGES,
  DetectedLanguage,
  REGIONAL_DIALECTS,
  SUPPORTED_LANGUAGES,
  normalizeLanguageCode,
} from '../../services/languageDetector';

interface LanguageDialectBarProps {
  selectedLanguageCode: string;
  onSelectLanguage: (code: string) => void;
  detectedLang: DetectedLanguage;
  autoMatchVoice: boolean;
  onToggleAutoMatchVoice: (checked: boolean) => void;
  isClonedVoiceSelected: boolean;
  charCount: number;
  wordCount: number;
}

/**
 * Modular prompt language, 646-language search, and regional accent selector bar.
 * Keeps cloned speaker selection intact when switching target languages (cross-lingual mode).
 */
export const LanguageDialectBar: React.FC<LanguageDialectBarProps> = ({
  selectedLanguageCode,
  onSelectLanguage,
  detectedLang,
  autoMatchVoice,
  onToggleAutoMatchVoice,
  isClonedVoiceSelected,
  charCount,
  wordCount,
}) => {
  const [showAllPicker, setShowAllPicker] = useState(false);
  const [langFilter, setLangFilter] = useState('');

  const effectiveBase = useMemo(() => {
    const active = selectedLanguageCode === 'AUTO' ? detectedLang.code : selectedLanguageCode;
    return normalizeLanguageCode(active).split('-')[0].toLowerCase();
  }, [selectedLanguageCode, detectedLang.code]);

  const regionalOptions = REGIONAL_DIALECTS[effectiveBase] || [];

  const filteredLanguages = useMemo(() => {
    const q = langFilter.trim().toLowerCase();
    const pool = showAllPicker ? ALL_646_LANGUAGES : SUPPORTED_LANGUAGES;
    if (!q) return pool;
    return ALL_646_LANGUAGES.filter(
      (lang) =>
        lang.name.toLowerCase().includes(q) || lang.code.toLowerCase().includes(q),
    );
  }, [showAllPicker, langFilter]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="vox-target-lang-select"
            className="text-xs font-semibold tracking-wider text-content-secondary flex items-center space-x-1.5"
          >
            <Languages className="w-3.5 h-3.5 text-brand" />
            <span>Prompt &amp; Output Language</span>
          </label>

          <select
            id="vox-target-lang-select"
            aria-label="Prompt and output language"
            value={selectedLanguageCode}
            onChange={(e) => onSelectLanguage(e.target.value)}
            className="bg-app border border-line rounded px-2.5 py-1 text-xs font-mono text-content-secondary hover:border-brand/50 focus:border-brand focus:outline-none cursor-pointer max-w-[230px]"
            title="Choose output language manually or keep on Auto-Detect"
          >
            {filteredLanguages.map((lang) => (
              <option key={lang.code} value={lang.code} className="bg-surface text-content">
                {lang.flag} {lang.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setShowAllPicker((prev) => !prev)}
            className={`flex items-center space-x-1 px-2 py-1 rounded text-2xs font-mono border transition-colors ${
              showAllPicker
                ? 'bg-brand/15 border-brand/50 text-brand'
                : 'bg-app border-line text-content-secondary hover:text-content hover:border-line-strong'
            }`}
            aria-expanded={showAllPicker}
            title="Browse or search all 646 supported neural cloning languages"
          >
            <Globe2 className="w-3 h-3" />
            <span>646 Languages</span>
          </button>

            <div className="flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full bg-surface border border-line text-2xs font-mono">
            <span className="w-1.5 h-1.5 rounded-full bg-success" />
            <span>{detectedLang.flag}</span>
            <span className="text-content font-medium">{detectedLang.name}</span>
            {selectedLanguageCode === 'AUTO' && (
              <span className="text-2xs text-brand/80">
                ({Math.round(detectedLang.confidence * 100)}%)
              </span>
            )}
          </div>

          {isClonedVoiceSelected ? (
            <div
            className="flex items-center space-x-1.5 px-2.5 py-0.5 rounded bg-brand/10 border border-brand/30 text-2xs font-mono text-brand"
              title="Selected cloned voice stays active and speaks the chosen output language"
            >
              <span>Cross-Lingual Clone Active</span>
            </div>
          ) : (
            <label
            className="flex items-center space-x-1 text-2xs font-mono text-content-secondary cursor-pointer px-2 py-0.5 rounded bg-app border border-line hover:border-brand/40"
              title="Automatically switch preset voice to match detected language"
            >
              <input
                type="checkbox"
                checked={autoMatchVoice}
                onChange={(e) => onToggleAutoMatchVoice(e.target.checked)}
                className="accent-brand w-3 h-3"
              />
              <span>Auto-Match Voice</span>
            </label>
          )}
        </div>

          <div className="text-2xs font-mono text-content-muted">
          {charCount} chars • {wordCount} words
        </div>
      </div>

      {(showAllPicker || regionalOptions.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-app border border-line rounded-lg px-2.5 py-1.5">
          {showAllPicker && (
            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-3 h-3 absolute left-2.5 top-2 text-content-muted" />
              <input
                type="text"
                aria-label="Filter 646 languages"
                value={langFilter}
                onChange={(e) => setLangFilter(e.target.value)}
                placeholder="Filter 646 languages (e.g. Malayalam, Yoruba, arb)..."
                className="w-full bg-surface border border-line rounded pl-7 pr-2.5 py-1 text-2xs text-content placeholder-content-muted focus:border-brand focus:outline-none font-mono"
              />
            </div>
          )}

          {regionalOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-2xs font-mono tracking-wider text-content-muted">
                Accent:
              </span>
              {regionalOptions.map((opt) => {
                const isSelected =
                  selectedLanguageCode.toLowerCase() === opt.code.toLowerCase();
                return (
                  <button
                    key={opt.code}
                    type="button"
                    onClick={() => onSelectLanguage(opt.code)}
                    className={`px-2 py-0.5 rounded text-2xs font-mono border transition-colors ${
                      isSelected
                        ? 'bg-brand/20 border-brand text-brand font-semibold'
                        : 'bg-surface border-line text-content-secondary hover:text-content hover:border-line-strong'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
