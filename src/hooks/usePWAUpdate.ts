import { useCallback, useEffect, useRef, useState } from 'react';

export interface PWAUpdateState {
  hasUpdate: boolean;
  updating: boolean;
  applyUpdate: () => void;
}

export function usePWAUpdate(): PWAUpdateState {
  const [hasUpdate, setHasUpdate] = useState(false);
  const [updating, setUpdating] = useState(false);
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const reloadedRef = useRef(false);

  useEffect(() => {
    if (!import.meta.env.PROD) return;
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    let cancelled = false;
    let cleanupUpdateFound: (() => void) | null = null;

    const triggerUpdateCheck = () => {
      const reg = registrationRef.current;
      if (reg && document.visibilityState === 'visible') {
        reg.update().catch(() => {});
      }
    };

    const watchRegistration = (reg: ServiceWorkerRegistration) => {
      registrationRef.current = reg;

      if (reg.waiting && navigator.serviceWorker.controller) {
        setHasUpdate(true);
      }

      const onUpdateFound = () => {
        const newWorker = reg.installing;
        if (!newWorker) return;

        const onStateChange = () => {
          if (
            newWorker.state === 'installed' &&
            navigator.serviceWorker.controller &&
            !cancelled
          ) {
            setHasUpdate(true);
          }
        };

        newWorker.addEventListener('statechange', onStateChange);
      };

      reg.addEventListener('updatefound', onUpdateFound);
      cleanupUpdateFound = () => {
        reg.removeEventListener('updatefound', onUpdateFound);
      };

      reg.update().catch(() => {});
    };

    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((reg) => {
        if (!cancelled) {
          watchRegistration(reg);
        }
      })
      .catch(() => {
        // SW registration failure should never break app UI
      });

    document.addEventListener('visibilitychange', triggerUpdateCheck);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', triggerUpdateCheck);
      if (cleanupUpdateFound) cleanupUpdateFound();
    };
  }, []);

  const applyUpdate = useCallback(() => {
    if (updating) return;
    const reg = registrationRef.current;
    const waiting = reg?.waiting;
    if (!waiting) {
      setHasUpdate(false);
      return;
    }

    setUpdating(true);

    const onControllerChange = () => {
      if (reloadedRef.current) return;
      reloadedRef.current = true;
      navigator.serviceWorker.removeEventListener(
        'controllerchange',
        onControllerChange
      );
      window.location.reload();
    };

    navigator.serviceWorker.addEventListener(
      'controllerchange',
      onControllerChange
    );
    waiting.postMessage({ type: 'SKIP_WAITING' });
  }, [updating]);

  return { hasUpdate, updating, applyUpdate };
}
