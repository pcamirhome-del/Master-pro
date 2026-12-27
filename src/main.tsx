import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

if (!import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .getRegistrations()
    .then((regs) => {
      for (const reg of regs) {
        void reg.unregister();
      }
    })
    .catch(() => {});
  if (typeof caches !== 'undefined') {
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) =>
                k.includes('workbox') ||
                k.startsWith('mediasafe-app-')
            )
            .map((k) => caches.delete(k))
        )
      )
      .catch(() => {});
  }
}

createRoot(document.getElementById('root')!).render(<App />);
