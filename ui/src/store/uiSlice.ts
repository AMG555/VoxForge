import { createSlice, PayloadAction } from '@reduxjs/toolkit';

export type WorkspaceUiMode = 'simple' | 'studio';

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
    // Private mode / blocked storage falls back to calm Simple mode.
  }
  return 'simple';
}

export interface UiState {
  uiMode: WorkspaceUiMode;
}

const initialState: UiState = {
  uiMode: readInitialUiMode(),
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
  },
});

export const { setUiMode } = uiSlice.actions;

export default uiSlice.reducer;
