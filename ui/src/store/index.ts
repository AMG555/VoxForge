import { configureStore } from '@reduxjs/toolkit';
import { TypedUseSelectorHook, useDispatch, useSelector } from 'react-redux';
import setupReducer from './setupSlice';
import timelineReducer from './timelineSlice';
import uiReducer from './uiSlice';
import { setupApi } from './setupApi';

export const store = configureStore({
  reducer: {
    setup: setupReducer,
    timeline: timelineReducer,
    ui: uiReducer,
    [setupApi.reducerPath]: setupApi.reducer,
  },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(setupApi.middleware),
});

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;

export const useAppDispatch: () => AppDispatch = useDispatch;
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
