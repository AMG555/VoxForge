import React, { useMemo, useState } from 'react';
import { Globe2, Search, Sparkles } from 'lucide-react';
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
  onLoadSample?: () => void;
  selectedVoiceLanguage?: string;
}

/**
 * Compact 1-line language, 646-language filter, and accent selector bar.
 * Keeps the synthesis stage uncluttered while exposing cross-lingual & regional controls on demand.
 */
export const LanguageDialectBar: React.FC<LanguageDialectBarProps> = ({
  selectedLanguageCode,
  onSelectLanguage,
  detectedLang,
  autoMatchVoice,
  onToggleAutoMatchVoice,
  isClonedVoiceSelected,
  onLoadSample,
  selectedVoiceLanguage,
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
      <div className="flex flex-wrap items-center justify-between gap-2 bg-surface/60 border border-line rounded-xl px-2.5 py-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <select
            id="vox-target-lang-select"
            aria-label="Prompt and output language"
            value={selectedLanguageCode}
            onChange={(e) => onSelectLanguage(e.target.value)}
            className="h-8 bg-app border border-line rounded-lg px-2.5 text-xs text-content-secondary hover:border-line-strong focus:border-brand focus:outline-none cursor-pointer max-w-full sm:max-w-[195px]"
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
            className={`inline-flex items-center gap-1 h-8 px-2 rounded-lg text-xs font-mono border transition-colors ${
              showAllPicker
                ? 'vf-tint-brand'
                : 'bg-app border-line text-content-muted hover:text-content hover:border-line-strong'
            }`}
            aria-expanded={showAllPicker}
            title="Browse all 646 languages or pick regional accent"
          >
            <Globe2 className="w-3.5 h-3.5" />
            <span>646</span>
          </button>

          <span className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-app border border-line text-2xs font-mono text-content-secondary">
            <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" />
            <span className="text-content font-medium truncate max-w-[120px]">{detectedLang.name}</span>
            {selectedLanguageCode === 'AUTO' && (
              <span className="text-content-muted">
                {Math.round(detectedLang.confidence * 100)}%
              </span>
            )}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isClonedVoiceSelected ? (
            <span
              className="vf-chip vf-chip-amber h-7 text-2xs font-mono"
              title="Selected cloned voice stays active and speaks the chosen output language"
            >
              Cross-lingual
            </span>
          ) : (
            <label
              className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-app border border-line text-2xs text-content-secondary hover:border-line-strong cursor-pointer whitespace-nowrap"
              title="Automatically match preset voice when typing another language"
            >
              <input
                type="checkbox"
                checked={autoMatchVoice}
                onChange={(e) => onToggleAutoMatchVoice(e.target.checked)}
                className="accent-brand w-3 h-3"
              />
              <span>Auto-match</span>
            </label>
          )}

          {onLoadSample && (
            <button
              type="button"
              onClick={onLoadSample}
              className="vf-btn h-8 text-2xs whitespace-nowrap"
              title={`Load native sample script for ${selectedVoiceLanguage || 'selected voice'}`}
            >
              <Sparkles className="w-3.5 h-3.5 text-brand" />
              <span>Sample</span>
            </button>
          )}
        </div>
      </div>

      {showAllPicker && (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-ink-900 border border-line rounded-lg px-2.5 py-2">
          <div className="relative flex-1 min-w-0 sm:min-w-[200px] max-w-sm">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
            <input
              type="text"
              aria-label="Filter 646 languages"
              value={langFilter}
              onChange={(e) => setLangFilter(e.target.value)}
              placeholder="Filter 646 languages (e.g. Malayalam, Yoruba, arb)…"
              className="w-full h-8 bg-surface border border-line rounded-lg pl-8 pr-3 text-xs text-content placeholder-content-muted focus:border-brand focus:outline-none"
            />
          </div>

          {regionalOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-2xs font-mono text-content-muted mr-1">Accent:</span>
              {regionalOptions.map((opt) => {
                const isSelected =
                  selectedLanguageCode.toLowerCase() === opt.code.toLowerCase();
                return (
                  <button
                    key={opt.code}
                    type="button"
                    onClick={() => onSelectLanguage(opt.code)}
                    className={`px-2 h-7 rounded-md text-2xs font-mono border transition-colors ${
                      isSelected
                        ? 'vf-tint-brand font-semibold'
                        : 'bg-surface border-line text-content-muted hover:text-content'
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
