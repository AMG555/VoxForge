import React from 'react';
import ReactDOM from 'react-dom/client';
import { Provider } from 'react-redux';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
// Native-script fallbacks only: duplicate latin/latin-ext/math/symbols subsets
// from each Noto package are omitted because Inter already covers Latin.
import './fonts/scriptFallbacks.css';
import App from './App';
import './index.css';
import { initDesktopApiTransport } from './services/desktopBridge';
import { store } from './store';
import { setDesktopMeta } from './store/setupSlice';

async function bootstrap() {
  const desktopInfo = await initDesktopApiTransport();
  if (desktopInfo) {
    store.dispatch(
      setDesktopMeta({
        isDesktop: true,
        platform: desktopInfo.platform,
        version: desktopInfo.version,
        serverBaseUrl: desktopInfo.server_base_url,
      })
    );
  }

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <Provider store={store}>
        <App />
      </Provider>
    </React.StrictMode>
  );
}

void bootstrap();
