import React, { useMemo, useState } from 'react';
import { ArrowUpDown, Globe2, Search, Sparkles } from 'lucide-react';
import {
  ALL_646_LANGUAGES,
  DetectedLanguage,
  LanguageOption,
  REGIONAL_DIALECTS,
  SUPPORTED_LANGUAGES,
  normalizeLanguageCode,
} from '../../services/languageDetector';

export type LanguageSortMode = 'recommended' | 'az' | 'za' | 'code' | 'native';
export type LanguageRegionFilter = 'all' | 'indic' | 'european' | 'asian' | 'middle_east' | 'romanized';

const INDIC_CODES = new Set([
  'ml', 'hi', 'ta', 'te', 'kn', 'bn', 'mr', 'gu', 'pa', 'ur', 'or', 'as', 'ne', 'si',
  'mal', 'hin', 'tam', 'tel', 'kan', 'ben', 'mar', 'guj', 'pan', 'urd', 'ori', 'asm', 'nep', 'npi', 'sin', 'san',
]);
const EUROPEAN_CODES = new Set([
  'en', 'de', 'fr', 'es', 'pt', 'it', 'nl', 'sv', 'nb', 'da', 'fi', 'pl', 'cs', 'sk',
  'hu', 'ro', 'bg', 'hr', 'sl', 'sr', 'bs', 'mk', 'sq', 'mt', 'is', 'lv', 'lt', 'et',
  'ga', 'cy', 'ca', 'gl', 'eu', 'el', 'ru', 'uk', 'be',
  'eng', 'deu', 'fra', 'spa', 'por', 'ita', 'nld', 'swe', 'nor', 'dan', 'fin', 'pol',
  'ces', 'slk', 'hun', 'ron', 'bul', 'hrv', 'slv', 'srp', 'ell', 'rus', 'ukr',
]);
const ASIAN_CODES = new Set([
  'ja', 'zh', 'ko', 'mn', 'id', 'ms', 'th', 'vi', 'fil', 'my', 'km', 'lo', 'jv', 'su', 'wuu', 'yue',
  'jpn', 'cmn', 'zho', 'kor', 'ind', 'msa', 'tha', 'vie', 'tgl', 'mya', 'khm', 'lao',
]);
const MIDDLE_EAST_CODES = new Set([
  'ar', 'fa', 'he', 'tr', 'ps', 'arb', 'arz', 'acm', 'apc', 'ary', 'ajp', 'aeb', 'apd', 'fas', 'heb', 'tur',
]);

function classifyLanguageRegion(lang: LanguageOption): LanguageRegionFilter {
  if (lang.isRomanized) return 'romanized';
  const base = lang.code.split(/[-_]/)[0].toLowerCase();
  if (INDIC_CODES.has(base)) return 'indic';
  if (EUROPEAN_CODES.has(base)) return 'european';
  if (ASIAN_CODES.has(base)) return 'asian';
  if (MIDDLE_EAST_CODES.has(base)) return 'middle_east';
  const nameLower = lang.name.toLowerCase();
  if (/(hindi|malayalam|tamil|telugu|kannada|bengali|marathi|gujarati|punjabi|odia|assamese|sanskrit|urdu|nepali)/.test(nameLower)) {
    return 'indic';
  }
  if (/(arabic|persian|farsi|kurdish|hebrew|turkish|syriac)/.test(nameLower)) {
    return 'middle_east';
  }
  if (/(chinese|japanese|korean|thai|vietnam|burmese|khmer|lao|malay|indones|tagalog|cantonese|mandarin)/.test(nameLower)) {
    return 'asian';
  }
  return 'all';
}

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
 * Compact 1-line language, 646-language filter/sort, and accent selector bar.
 * Keeps the synthesis stage uncluttered while exposing cross-lingual & regional sorting on demand.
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
  const [langSort, setLangSort] = useState<LanguageSortMode>('recommended');
  const [regionFilter, setRegionFilter] = useState<LanguageRegionFilter>('all');

  const effectiveBase = useMemo(() => {
    const active = selectedLanguageCode === 'AUTO' ? detectedLang.code : selectedLanguageCode;
    return normalizeLanguageCode(active).split('-')[0].toLowerCase();
  }, [selectedLanguageCode, detectedLang.code]);

  const regionalOptions = REGIONAL_DIALECTS[effectiveBase] || [];

  const filteredLanguages = useMemo(() => {
    const q = langFilter.trim().toLowerCase();
    const basePool = showAllPicker || q || regionFilter !== 'all' ? ALL_646_LANGUAGES : SUPPORTED_LANGUAGES;
    const matched = basePool.filter((lang) => {
      if (lang.code === 'AUTO') return true;
      if (q && !lang.name.toLowerCase().includes(q) && !lang.code.toLowerCase().includes(q)) {
        return false;
      }
      if (regionFilter !== 'all' && classifyLanguageRegion(lang) !== regionFilter) {
        return false;
      }
      return true;
    });

    // Always keep the active selection selectable
    if (selectedLanguageCode !== 'AUTO' && !matched.some((l) => l.code === selectedLanguageCode)) {
      const current = ALL_646_LANGUAGES.find((l) => l.code === selectedLanguageCode);
      if (current) matched.push(current);
    }

    const autoItem = matched.find((l) => l.code === 'AUTO');
    const rest = matched.filter((l) => l.code !== 'AUTO');
    if (langSort === 'az') {
      rest.sort((a, b) => a.name.localeCompare(b.name));
    } else if (langSort === 'za') {
      rest.sort((a, b) => b.name.localeCompare(a.name));
    } else if (langSort === 'code') {
      rest.sort((a, b) => a.code.localeCompare(b.code));
    } else if (langSort === 'native') {
      rest.sort((a, b) => {
        const na = a.nativeScript ? 0 : 1;
        const nb = b.nativeScript ? 0 : 1;
        return na - nb || a.name.localeCompare(b.name);
      });
    }
    return autoItem ? [autoItem, ...rest] : rest;
  }, [showAllPicker, langFilter, langSort, regionFilter, selectedLanguageCode]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <select
            id="vox-target-lang-select"
            aria-label="Prompt and output language"
            value={selectedLanguageCode}
            onChange={(e) => onSelectLanguage(e.target.value)}
            className="h-8 bg-surface border border-line rounded-lg px-2.5 text-xs text-content-secondary hover:border-line-strong focus:border-brand focus:outline-none cursor-pointer max-w-full sm:max-w-[230px]"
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
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs font-mono border transition-colors ${
              showAllPicker || regionFilter !== 'all' || langFilter.trim() !== '' || langSort !== 'recommended'
                ? 'vf-tint-brand'
                : 'bg-app border-line text-content-muted hover:text-content hover:border-line-strong'
            }`}
            aria-expanded={showAllPicker}
            title="Sort and filter all 646 languages by region or accent"
          >
            <Globe2 className="w-3.5 h-3.5" />
            <span>All 646 languages</span>
          </button>

          <span
            className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-app border border-line text-2xs font-mono text-content-secondary"
            title={
              selectedLanguageCode === 'AUTO'
                ? `Detected from the text typed above (${Math.round(detectedLang.confidence * 100)}% confidence)`
                : `Output language is pinned manually; the text reads as ${detectedLang.name}`
            }
          >
            <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" />
            <span className="text-content-muted">
              {selectedLanguageCode === 'AUTO' ? 'Detected' : 'Pinned'}
            </span>
            <span className="text-content font-medium truncate max-w-[125px]">{detectedLang.name}</span>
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
        <div className="space-y-2 bg-ink-900 border border-line rounded-lg px-2.5 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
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

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Sort languages"
                value={langSort}
                onChange={(e) => setLangSort(e.target.value as LanguageSortMode)}
                className="h-8 bg-surface border border-line rounded-lg px-2 text-2xs font-mono text-content-secondary hover:border-line-strong focus:border-brand focus:outline-none cursor-pointer"
                title="Sort languages list"
              >
                <option value="recommended" className="bg-surface text-content">Sort: Curated</option>
                <option value="az" className="bg-surface text-content">Sort: A–Z</option>
                <option value="za" className="bg-surface text-content">Sort: Z–A</option>
                <option value="code" className="bg-surface text-content">Sort: Code</option>
                <option value="native" className="bg-surface text-content">Sort: Native Script</option>
              </select>
              <div className="flex items-center gap-1 text-2xs font-mono text-content-muted">
                <ArrowUpDown className="w-3 h-3" />
                <span>{Math.max(0, filteredLanguages.length - 1)} langs</span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { id: 'all', label: 'All regions' },
                  { id: 'indic', label: 'Indic' },
                  { id: 'romanized', label: 'Romanized' },
                  { id: 'european', label: 'European' },
                  { id: 'asian', label: 'Asian' },
                  { id: 'middle_east', label: 'Middle East' },
                ] as const
              ).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setRegionFilter(r.id)}
                  className={`px-2 h-7 rounded-md text-2xs font-mono border transition-colors ${
                    regionFilter === r.id
                      ? 'vf-tint-brand font-semibold'
                      : 'bg-surface border-line text-content-muted hover:text-content'
                  }`}
                >
                  {r.label}
                </button>
              ))}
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
        </div>
      )}
    </div>
  );
};
