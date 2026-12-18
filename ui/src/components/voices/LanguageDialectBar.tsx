import React, { useMemo, useState } from 'react';
import { FileText, Filter, Globe2 } from 'lucide-react';
import {
  ALL_646_LANGUAGES,
  DetectedLanguage,
  LanguageOption,
  REGIONAL_DIALECTS,
  normalizeLanguageCode,
} from '../../services/languageDetector';
import { StudioSelect, StudioSelectOption, StudioSwitch } from '../common/StudioControls';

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

const SORT_OPTIONS: StudioSelectOption<LanguageSortMode>[] = [
  { value: 'recommended', label: 'Sort: Curated' },
  { value: 'az', label: 'Sort: A–Z' },
  { value: 'za', label: 'Sort: Z–A' },
  { value: 'code', label: 'Sort: ISO Code' },
  { value: 'native', label: 'Sort: Native Script' },
];

/**
 * Single-step searchable 646-language selector + compact region filter + dialect strip.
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
  const [showFilters, setShowFilters] = useState(false);
  const [langSort, setLangSort] = useState<LanguageSortMode>('recommended');
  const [regionFilter, setRegionFilter] = useState<LanguageRegionFilter>('all');

  const effectiveBase = useMemo(() => {
    const active = selectedLanguageCode === 'AUTO' ? detectedLang.code : selectedLanguageCode;
    return normalizeLanguageCode(active).split('-')[0].toLowerCase();
  }, [selectedLanguageCode, detectedLang.code]);

  const regionalOptions = REGIONAL_DIALECTS[effectiveBase] || [];

  const languageOptions: StudioSelectOption<string>[] = useMemo(() => {
    const matched = ALL_646_LANGUAGES.filter((lang) => {
      if (lang.code === 'AUTO') return true;
      if (regionFilter !== 'all' && classifyLanguageRegion(lang) !== regionFilter) return false;
      return true;
    });

    if (selectedLanguageCode !== 'AUTO' && !matched.some((l) => l.code === selectedLanguageCode)) {
      const current = ALL_646_LANGUAGES.find((l) => l.code === selectedLanguageCode);
      if (current) matched.push(current);
    }

    const autoItem = matched.find((l) => l.code === 'AUTO');
    const rest = matched.filter((l) => l.code !== 'AUTO');
    if (langSort === 'az') rest.sort((a, b) => a.name.localeCompare(b.name));
    else if (langSort === 'za') rest.sort((a, b) => b.name.localeCompare(a.name));
    else if (langSort === 'code') rest.sort((a, b) => a.code.localeCompare(b.code));
    else if (langSort === 'native') {
      rest.sort((a, b) => (a.nativeScript ? 0 : 1) - (b.nativeScript ? 0 : 1) || a.name.localeCompare(b.name));
    }

    const ordered = autoItem ? [autoItem, ...rest] : rest;
    return ordered.map((l) => ({
      value: l.code,
      label: l.code === 'AUTO' ? 'Auto-detect language' : `${l.name}`,
      badge: l.code === 'AUTO' ? 'AUTO' : l.code,
      keywords: `${l.code} ${l.name} ${l.nativeScript || ''}`,
    }));
  }, [langSort, regionFilter, selectedLanguageCode]);

  const nonAutoCount = Math.max(0, languageOptions.filter((o) => o.value !== 'AUTO').length);
  const filtersModified = regionFilter !== 'all' || langSort !== 'recommended';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0 basis-full sm:basis-auto sm:flex-1">
          <StudioSelect
            id="vox-target-lang-select"
            aria-label="Prompt and output language"
            value={selectedLanguageCode}
            onChange={onSelectLanguage}
            options={languageOptions}
            searchable
            searchPlaceholder={`Search ${nonAutoCount} languages or ISO codes…`}
            renderLeading={<Globe2 className="w-3.5 h-3.5 text-content-muted" />}
            className="w-full min-w-[220px] sm:min-w-0 sm:w-[264px]"
          />

          <button
            type="button"
            onClick={() => setShowFilters((v) => !v)}
            aria-expanded={showFilters}
            title="Filter by region, script, or accent dialect"
            className={`vf-btn h-8 px-2.5 text-xs ${
              showFilters || filtersModified ? 'vf-tint-brand' : ''
            }`}
          >
            <Filter className="w-3.5 h-3.5" />
            <span>{regionFilter === 'all' ? 'Region' : regionFilter.replace('_', ' ')}</span>
          </button>

          <span
            className="vf-status h-8 px-2.5 rounded-md bg-well border border-line text-xs"
            title={
              selectedLanguageCode === 'AUTO'
                ? `Detected from script (${Math.round(detectedLang.confidence * 100)}% confidence)`
                : `Pinned output language; detected script: ${detectedLang.name}`
            }
          >
            <span className="vf-status-dot text-success" />
            <span className="text-content-muted">
              {selectedLanguageCode === 'AUTO' ? 'Detected' : 'Pinned'}
            </span>
            <span className="text-content font-medium truncate max-w-[150px]">{detectedLang.name}</span>
            {selectedLanguageCode === 'AUTO' && (
              <span className="font-mono text-2xs text-content-muted vf-tnum">
                {Math.round(detectedLang.confidence * 100)}%
              </span>
            )}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isClonedVoiceSelected ? (
            <span
              className="vf-chip vf-chip-amber h-7 text-2xs font-mono"
              title="Selected cloned voice stays active and speaks the chosen output language"
            >
              Cross-lingual
            </span>
          ) : (
            <div
              className="h-8 px-2.5 rounded-md bg-well border border-line flex items-center"
              title="Automatically match preset voice when typing another language"
            >
              <StudioSwitch
                size="sm"
                checked={autoMatchVoice}
                onChange={onToggleAutoMatchVoice}
                label="Auto-match"
              />
            </div>
          )}

          {onLoadSample && (
            <button
              type="button"
              onClick={onLoadSample}
              className="vf-btn h-8 text-xs"
              title={`Load native sample script for ${selectedVoiceLanguage || 'selected voice'}`}
            >
              <FileText className="w-3.5 h-3.5 text-content-muted" />
              <span>Sample</span>
            </button>
          )}
        </div>
      </div>

      {(showFilters || regionalOptions.length > 0 && showFilters) && (
        <div className="bg-well border border-line rounded-md px-3 py-2 flex flex-wrap items-center justify-between gap-2">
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
                className={`px-2 h-6 rounded text-2xs border transition-colors ${
                  regionFilter === r.id
                    ? 'vf-tint-brand font-medium'
                    : 'bg-surface border-line text-content-muted hover:text-content'
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {regionalOptions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-2xs text-content-muted mr-0.5">Accent:</span>
                {regionalOptions.map((opt) => {
                  const isSelected = selectedLanguageCode.toLowerCase() === opt.code.toLowerCase();
                  return (
                    <button
                      key={opt.code}
                      type="button"
                      onClick={() => onSelectLanguage(opt.code)}
                      className={`px-2 h-6 rounded text-2xs font-mono border transition-colors ${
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
            <StudioSelect
              aria-label="Sort languages"
              value={langSort}
              onChange={setLangSort}
              options={SORT_OPTIONS}
              searchable={false}
              size="sm"
              className="w-36"
            />
          </div>
        </div>
      )}
    </div>
  );
};
