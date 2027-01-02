import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import {
  normalizeFavoriteVoiceIds,
  persistFavoriteVoiceIds,
  readStoredFavoriteVoiceIds,
} from '../utils/voiceFavorites';

export type WorkspaceUiMode = 'simple' | 'studio';
export type SidecarLivePhase = 'unknown' | 'offline' | 'starting' | 'ready' | 'error';

export const UI_MODE_STORAGE_KEY = 'voxforge_ui_mode';

export function readInitialUiMode(): WorkspaceUiMode {
  if (typeof window === 'undefined') return 'simple';
  try {
    const saved = window.localStorage.getItem(UI_MODE_STORAGE_KEY);
    if (saved === 'simple' || saved === 'studio') return saved;
    if (window.localStorage.getItem('voxforge_studio_pro_mode') === 'true') {
      return 'studio';
    }
  } catch {
    // Private mode / blocked storage falls back to calm Essentials mode.
  }
  return 'simple';
}

export interface UiState {
  uiMode: WorkspaceUiMode;
  favoriteVoiceIds: string[];
  sidecarPhase: SidecarLivePhase;
}

const initialState: UiState = {
  uiMode: readInitialUiMode(),
  favoriteVoiceIds: readStoredFavoriteVoiceIds(),
  sidecarPhase: 'unknown',
};

const uiSlice = createSlice({
  name: 'ui',
  initialState,
  reducers: {
    setUiMode(state, action: PayloadAction<WorkspaceUiMode>) {
      state.uiMode = action.payload;
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(UI_MODE_STORAGE_KEY, action.payload);
        } catch {
          // Ignore storage quota / privacy errors.
        }
      }
    },
    toggleFavoriteVoice(state, action: PayloadAction<string>) {
      const id = action.payload.trim();
      if (!id) return;
      const next = normalizeFavoriteVoiceIds(state.favoriteVoiceIds);
      const idx = next.indexOf(id);
      if (idx >= 0) {
        next.splice(idx, 1);
      } else {
        next.push(id);
      }
      state.favoriteVoiceIds = next;
      persistFavoriteVoiceIds(next);
    },
    removeFavoriteVoice(state, action: PayloadAction<string>) {
      const id = action.payload.trim();
      if (!id || !state.favoriteVoiceIds.includes(id)) return;
      state.favoriteVoiceIds = normalizeFavoriteVoiceIds(
        state.favoriteVoiceIds.filter((existing) => existing !== id)
      );
      persistFavoriteVoiceIds(state.favoriteVoiceIds);
    },
    setSidecarPhase(state, action: PayloadAction<SidecarLivePhase>) {
      state.sidecarPhase = action.payload;
    },
  },
});

export const { setUiMode, toggleFavoriteVoice, removeFavoriteVoice, setSidecarPhase } =
  uiSlice.actions;

export default uiSlice.reducer;
