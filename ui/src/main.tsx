import React from 'react';
import ReactDOM from 'react-dom/client';
import { Provider } from 'react-redux';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
// Script fallbacks: Inter/JetBrains Mono are Latin-only, so complex-script voice
// names (Malayalam, Devanagari, Tamil, …) would otherwise drop to an un-hinted
// system font and render muddily at list size. Self-hosted + unicode-range-gated,
// so a subset only downloads when text in that script is actually on screen.
import '@fontsource-variable/noto-sans-devanagari';
import '@fontsource-variable/noto-sans-malayalam';
import '@fontsource-variable/noto-sans-tamil';
import '@fontsource-variable/noto-sans-telugu';
import '@fontsource-variable/noto-sans-kannada';
import '@fontsource-variable/noto-sans-bengali';
import '@fontsource-variable/noto-sans-gujarati';
import '@fontsource-variable/noto-sans-gurmukhi';
import '@fontsource-variable/noto-sans-arabic';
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
