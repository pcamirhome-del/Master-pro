import { useCallback, useEffect, useRef, useState } from 'react';

const RELOAD_GUARD_KEY = 'mediasafe-sw-reload-guard-v1';
const RELOAD_GUARD_WINDOW_MS = 30_000;

export interface PWAUpdateState {
  hasUpdate: boolean;
  updating: boolean;
  applyUpdate: () => void;
}

function canTriggerReloadOnce(): boolean {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_GUARD_KEY);
    if (raw) {
      const ts = Number(raw);
      if (Number.isFinite(ts) && Date.now() - ts < RELOAD_GUARD_WINDOW_MS) {
        return false;
      }
    }
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
    return true;
  } catch {
    return true;
  }
}

export function usePWAUpdate(): PWAUpdateState {
  const [hasUpdate, setHasUpdate] = useState(false);
  const [updating, setUpdating] = useState(false);
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const reloadedRef = useRef(false);
  const listenerRef = useRef<(() => void) | null>(null);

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
      if (listenerRef.current) {
        navigator.serviceWorker.removeEventListener(
          'controllerchange',
          listenerRef.current
        );
        listenerRef.current = null;
      }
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
      listenerRef.current = null;
      if (canTriggerReloadOnce()) {
        window.location.reload();
      } else {
        setUpdating(false);
        setHasUpdate(false);
      }
    };

    listenerRef.current = onControllerChange;
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      onControllerChange
    );
    waiting.postMessage({ type: 'SKIP_WAITING' });
  }, [updating]);

  return { hasUpdate, updating, applyUpdate };
}
