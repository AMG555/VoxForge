import React, { useState } from 'react';
import { ArrowRightLeft, FolderDown, Mic, Plus, Search, SlidersHorizontal, Star, Trash2, Check, X } from 'lucide-react';
import { Voice } from '../../types';
import { getEngineDisplayName } from '../../services/engineMetadata';
import { compactEngineCode, isCustomVoice } from '../../utils/voiceHelpers';
import type { InstalledVoiceModelOption, VoiceLanguageOption } from '../../utils/voiceFilters';
import { StudioSelect, StudioSelectOption } from '../common/StudioControls';

export type VoiceSortMode = 'recommended' | 'fidelity' | 'az' | 'za' | 'language';
export type VoiceRosterFilter = 'all' | 'favorites' | 'cloned' | 'neural' | 'offline';

interface VoiceRosterProps {
  showMobileDrawer: boolean;
  onCloseMobileDrawer: () => void;
  filteredVoices: Voice[];
  selectedVoiceId: string;
  onSelectVoice: (voice: Voice) => void;
  onDeleteCustomVoice: (voiceId: string) => void;
  onOpenClone: () => void;
  onOpenDesign: () => void;
  onOpenBlend: () => void;
  onTriggerImport: () => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  rosterFilter: VoiceRosterFilter;
  onRosterFilterChange: (f: VoiceRosterFilter) => void;
  langFilter: string;
  onLangFilterChange: (lang: string) => void;
  availableLanguageOptions: VoiceLanguageOption[];
  modelFilter: string;
  onModelFilterChange: (model: string) => void;
  installedModels: InstalledVoiceModelOption[];
  onClearFilters: () => void;
  totalVoiceCount: number;
  clonedVoiceCount: number;
  runtimeStatusLoaded: boolean;
  runtimeStatusError: string | null;
  sortBy: VoiceSortMode;
  onSortByChange: (s: VoiceSortMode) => void;
  favoriteVoiceIds: string[];
  favoriteVoiceCount: number;
  onToggleFavoriteVoice: (voiceId: string) => void;
  simpleMode?: boolean;
}

const SORT_OPTIONS: StudioSelectOption<VoiceSortMode>[] = [
  { value: 'recommended', label: 'Best Fit' },
  { value: 'fidelity', label: 'Max Quality' },
  { value: 'az', label: 'Name (A–Z)' },
  { value: 'za', label: 'Name (Z–A)' },
  { value: 'language', label: 'Language' },
];

function formatBidiSafeVoiceName(name: string): React.ReactNode {
  const match = name.match(/^(.*?\s-\s)([^)]+)(\))$/);
  if (!match) return name;
  return (
    <>
      {match[1]}
      <bdi dir="auto">{match[2]}</bdi>
      {match[3]}
    </>
  );
}

export const VoiceRoster: React.FC<VoiceRosterProps> = ({
  showMobileDrawer,
  onCloseMobileDrawer,
  filteredVoices,
  selectedVoiceId,
  onSelectVoice,
  onDeleteCustomVoice,
  onOpenClone,
  onOpenDesign,
  onOpenBlend,
  onTriggerImport,
  searchQuery,
  onSearchChange,
  rosterFilter,
  onRosterFilterChange,
  langFilter,
  onLangFilterChange,
  availableLanguageOptions,
  modelFilter,
  onModelFilterChange,
  installedModels,
  onClearFilters,
  totalVoiceCount,
  clonedVoiceCount,
  runtimeStatusLoaded,
  runtimeStatusError,
  sortBy,
  onSortByChange,
  favoriteVoiceIds,
  favoriteVoiceCount,
  onToggleFavoriteVoice,
  simpleMode = false,
}) => {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const favoriteSet = new Set(favoriteVoiceIds);

  const langOptions: StudioSelectOption<string>[] = [
    {
      value: 'all',
      label: 'All languages',
      badge: availableLanguageOptions.length > 0 ? String(availableLanguageOptions.length) : undefined,
      keywords: 'all languages',
    },
    ...availableLanguageOptions.map((option) => ({
      value: option.code,
      label: option.code.toUpperCase() === 'AUTO' ? 'AUTO' : option.code,
      sublabel: option.displayName,
      badge: String(option.count),
      keywords: `${option.code} ${option.displayName}`,
    })),
  ];

  const modelOptions: StudioSelectOption<string>[] = [
    {
      value: 'all',
      label: 'All models',
      badge: installedModels.length > 0 ? String(installedModels.length) : undefined,
      keywords: 'all models',
    },
    ...installedModels.map((model) => ({
      value: model.value,
      label: model.label,
      sublabel: model.sublabel,
      badge: String(model.count),
      keywords: `${model.engineId} ${model.label} ${model.sublabel} ${model.value}`,
    })),
  ];

  const hasInstalledModels = installedModels.length > 0;
  const hasActiveFilters =
    langFilter.trim().toLowerCase() !== 'all' ||
    modelFilter.trim() !== 'all' ||
    searchQuery.trim().length > 0;
  const noFavoritesAtAll = rosterFilter === 'favorites' && favoriteVoiceCount === 0;
  const noClonesAtAll = rosterFilter === 'cloned' && clonedVoiceCount === 0;

  return (
    <aside
      aria-label="Voice directory"
      className={`${
        showMobileDrawer
          ? 'fixed inset-y-0 left-0 z-40 w-[min(284px,86vw)] flex shadow-elev2'
          : 'hidden'
      } md:static md:z-auto md:flex md:w-[232px] lg:w-[252px] md:shadow-none shrink-0 border-r border-line bg-surface flex-col h-full select-none`}
    >
      <div className="p-3 border-b border-line space-y-2">
        <button
          type="button"
          onClick={onOpenClone}
          className="vf-btn w-full justify-center h-8 text-xs font-medium text-content"
          title="Clone a new voice from microphone, file, or URL"
        >
          <Plus className="w-3.5 h-3.5 text-brand" />
          <span>Clone voice</span>
        </button>

        {simpleMode ? (
          <button
            type="button"
            onClick={onOpenDesign}
            className="vf-btn w-full h-7 px-2 justify-center text-2xs"
            title="Design synthetic voice from prompt"
          >
            <SlidersHorizontal className="w-3 h-3 text-content-muted shrink-0" />
            <span>Design a voice</span>
          </button>
        ) : (
          <div className="grid grid-cols-3 gap-1 text-2xs">
            <button
              type="button"
              onClick={onOpenDesign}
              className="vf-btn h-7 px-1.5 justify-center text-2xs"
              title="Design synthetic voice from prompt"
            >
              <SlidersHorizontal className="w-3 h-3 text-content-muted shrink-0" />
              <span>Design</span>
            </button>
            <button
              type="button"
              onClick={onOpenBlend}
              className="vf-btn h-7 px-1.5 justify-center text-2xs"
              title="Blend two voice profiles"
            >
              <ArrowRightLeft className="w-3 h-3 text-content-muted shrink-0" />
              <span>Blend</span>
            </button>
            <button
              type="button"
              onClick={onTriggerImport}
              className="vf-btn h-7 px-1.5 justify-center text-2xs"
              title="Import .voxpersona bundle"
            >
              <FolderDown className="w-3 h-3 text-content-muted shrink-0" />
              <span>Import</span>
            </button>
          </div>
        )}

        <div className="relative">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted pointer-events-none" />
          <input
            type="text"
            aria-label="Search voices and languages"
            placeholder="Filter voices…"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            className="vf-input h-8 pl-8 pr-3 text-xs"
          />
        </div>

        <div className="vf-segment w-full grid grid-cols-5" role="tablist" aria-label="Voice category">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'favorites', label: 'Favorites' },
              { id: 'cloned', label: 'Cloned' },
              { id: 'neural', label: 'Neural' },
              { id: 'offline', label: 'Local' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={rosterFilter === tab.id}
              aria-label={
                tab.id === 'favorites' ? `Favorites (${favoriteVoiceCount})` : tab.label
              }
              title={
                tab.id === 'favorites'
                  ? 'Show favorite voices'
                  : undefined
              }
              onClick={() => onRosterFilterChange(tab.id)}
              className={`vf-segment-item justify-center px-0.5 text-2xs ${
                rosterFilter === tab.id ? 'is-active' : ''
              }`}
            >
              {tab.id === 'favorites' ? (
                <span className="inline-flex items-center gap-0.5">
                  <Star
                    className={`w-3 h-3 ${
                      rosterFilter === 'favorites' ? 'text-brand' : 'text-content-muted'
                    }`}
                    fill={rosterFilter === 'favorites' ? 'currentColor' : 'none'}
                    aria-hidden
                  />
                  {favoriteVoiceCount > 0 && (
                    <span className="font-mono text-[10px] vf-tnum">{favoriteVoiceCount}</span>
                  )}
                </span>
              ) : (
                tab.label
              )}
            </button>
          ))}
        </div>

        <div className="space-y-1.5">
          <StudioSelect
            aria-label="Filter voices by language"
            value={langFilter}
            onChange={onLangFilterChange}
            options={langOptions}
            size="sm"
            searchPlaceholder="Search language or code"
          />
          {!simpleMode && (
            <StudioSelect
              aria-label="Filter voices by installed model"
              value={modelFilter}
              onChange={onModelFilterChange}
              options={modelOptions}
              disabled={!hasInstalledModels}
              size="sm"
              searchPlaceholder="Search installed models"
            />
          )}
          {!simpleMode && (
            <StudioSelect
              aria-label="Sort voices"
              value={sortBy}
              onChange={onSortByChange}
              options={SORT_OPTIONS}
              searchable={false}
              size="sm"
            />
          )}
          {!simpleMode && !hasInstalledModels && (
            <p
              className="text-[10px] leading-snug text-content-muted"
              role={!runtimeStatusLoaded && !runtimeStatusError ? 'status' : undefined}
            >
              {!runtimeStatusLoaded
                ? runtimeStatusError
                  ? 'Installed models unavailable — retrying.'
                  : 'Checking installed models…'
                : 'No local voice models installed on this device.'}
            </p>
          )}
          {hasActiveFilters && (
            <div className="flex items-center justify-between gap-2 text-[10px] text-content-muted">
              <span className="vf-tnum">
                {filteredVoices.length} of {totalVoiceCount} voices
              </span>
              <button
                type="button"
                onClick={onClearFilters}
                aria-label="Clear voice filters"
                className="font-medium text-brand hover:underline"
              >
                Clear filters
              </button>
            </div>
          )}
        </div>
      </div>

      <div
        role="listbox"
        aria-label="Voice library list"
        className="flex-1 overflow-y-auto divide-y divide-line/50 pb-6 vf-scroll"
      >
        {filteredVoices.length === 0 ? (
          <div className="p-5 text-center space-y-2.5">
            <p className="text-xs text-content-muted">
              {noFavoritesAtAll
                ? 'No favorite voices yet. Tap the star on any voice to pin it here.'
                : noClonesAtAll
                ? 'No cloned voices yet.'
                : hasActiveFilters
                ? 'No voices match the active filters.'
                : 'No matching voices found.'}
            </p>
            {noFavoritesAtAll && (
              <button
                type="button"
                onClick={() => onRosterFilterChange('all')}
                className="vf-btn h-7 text-2xs mx-auto"
              >
                Browse all voices
              </button>
            )}
            {noClonesAtAll && (
              <button
                type="button"
                onClick={onOpenClone}
                className="vf-btn vf-btn-primary h-7 text-2xs mx-auto"
              >
                <Mic className="w-3 h-3" />
                <span>Clone Voice</span>
              </button>
            )}
            {!noFavoritesAtAll && !noClonesAtAll && hasActiveFilters && (
              <button
                type="button"
                onClick={onClearFilters}
                className="vf-btn h-7 text-2xs mx-auto"
              >
                Clear filters
              </button>
            )}
          </div>
        ) : (
          filteredVoices.map((voice) => {
            const selected = selectedVoiceId === voice.id;
            const custom = isCustomVoice(voice);
            const isFavorite = favoriteSet.has(voice.id);
            const isConfirming = confirmDeleteId === voice.id;
            const engineTag = compactEngineCode(voice.engine_id);
            const isLow =
              voice.id.toLowerCase().includes('x_low') || voice.id.toLowerCase().endsWith('-low');

            return (
              <div
                key={voice.id}
                className={`relative group border-l-2 transition-colors ${
                  selected ? 'bg-elevated border-brand' : 'border-transparent hover:bg-elevated/45'
                }`}
              >
                <div className="flex items-center gap-1 px-2.5 py-1.5">
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onSelectVoice(voice);
                      onCloseMobileDrawer();
                    }}
                    className="flex-1 min-w-0 text-left focus-visible:outline-none"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        title={voice.name}
                        className={`vf-roster-name text-xs truncate ${
                          selected
                            ? 'text-content font-semibold'
                            : 'text-content-secondary group-hover:text-content'
                        }`}
                      >
                        {formatBidiSafeVoiceName(voice.name)}
                      </span>
                      <span className="text-2xs font-mono text-content-muted vf-tnum shrink-0">
                        {!voice.language || voice.language.toUpperCase() === 'AUTO'
                          ? 'AUTO'
                          : voice.language}
                      </span>
                    </div>
                    {!simpleMode && (
                      <div className="flex items-center justify-between gap-1.5 text-2xs text-content-muted leading-tight">
                        <span
                          className="font-mono opacity-80"
                          title={
                            engineTag === 'STUDIO'
                              ? 'VoxForge Studio Engine (sidecar cloning or explicit Tone Match)'
                              : getEngineDisplayName(voice.engine_id)
                          }
                        >
                          {engineTag}
                        </span>
                        <span className="flex items-center gap-1.5 shrink-0">
                          {isLow && <span className="text-content-muted">compact</span>}
                          {custom && voice.similarity_score !== undefined && (
                            <span
                              className={`font-mono vf-tnum ${
                                voice.similarity_score >= 0.85 ? 'text-success' : 'text-content-muted'
                              }`}
                            >
                              {(voice.similarity_score * 100).toFixed(0)}%
                            </span>
                          )}
                        </span>
                      </div>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => onToggleFavoriteVoice(voice.id)}
                    aria-pressed={isFavorite}
                    aria-label={
                      isFavorite
                        ? `Remove ${voice.name} from favorites`
                        : `Add ${voice.name} to favorites`
                    }
                    title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                    className={`vf-icon-btn w-6 h-6 shrink-0 transition-opacity ${
                      isFavorite
                        ? 'text-brand opacity-100'
                        : 'text-content-muted hover:text-brand opacity-60 group-hover:opacity-100 focus-visible:opacity-100'
                    }`}
                  >
                    <Star
                      className="w-3 h-3"
                      fill={isFavorite ? 'currentColor' : 'none'}
                      aria-hidden
                    />
                  </button>

                  {custom && (
                    <div className="shrink-0 flex items-center">
                      {isConfirming ? (
                        <div className="flex items-center gap-0.5 bg-surface border border-line-strong rounded p-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              onDeleteCustomVoice(voice.id);
                            }}
                            aria-label={`Confirm delete ${voice.name}`}
                            title="Confirm delete"
                            className="p-1 rounded text-danger hover:bg-danger/15"
                          >
                            <Check className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            aria-label="Cancel delete"
                            title="Cancel delete"
                            className="p-1 rounded text-content-muted hover:text-content"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(voice.id)}
                          aria-label={`Delete custom voice ${voice.name}`}
                          title="Delete custom voice profile"
                          className="vf-icon-btn w-6 h-6 text-content-muted hover:text-danger opacity-70 group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
