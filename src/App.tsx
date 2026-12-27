import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import {
  DownloadCloud,
  FolderHeart,
  Home,
  WifiOff,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { PWAInstallButton } from './components/PWAInstallButton';
import {
  APP_VERSION,
  CHANGELOG_STORAGE_KEY,
} from './constants/version';

const DownloaderTab = lazy(() =>
  import('./components/DownloaderTab').then((m) => ({ default: m.DownloaderTab }))
);
const HomeBrowserTab = lazy(() =>
  import('./components/HomeBrowserTab').then((m) => ({ default: m.HomeBrowserTab }))
);
const LibraryTab = lazy(() =>
  import('./components/LibraryTab').then((m) => ({ default: m.LibraryTab }))
);
const UpdatesModal = lazy(() =>
  import('./components/UpdatesModal').then((m) => ({ default: m.UpdatesModal }))
);

function TabFallback() {
  return (
    <div className="fluent-glass rounded-2xl p-8 flex items-center justify-center gap-2.5 text-sm text-sky-200">
      <Loader2 className="w-4 h-4 animate-spin text-sky-400 shrink-0" />
      <span>جاري التحميل...</span>
    </div>
  );
}
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { usePWAUpdate } from './hooks/usePWAUpdate';
import {
  cancelDownloadJob,
  cleanupAllActiveDownloads,
  pauseDownloadJob,
  startOrResumeDownload,
} from './services/downloadManager';
import {
  deleteLibraryItem,
  getAllJobs,
  getAllLibraryItems,
  getJob,
  getLibraryItem,
  getPreference,
  setPreference,
  subscribeStorageSync,
} from './services/storage';
import type {
  DownloadJob,
  InspectedMedia,
  LibraryItem,
  MediaFormat,
  ScannedMediaAsset,
  TabId,
  TrimOptions,
} from './types/media';

function extractSharedUrlFromLocation(): string {
  const params = new URLSearchParams(window.location.search);
  const candidates = [
    params.get('url'),
    params.get('text'),
    params.get('title'),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = candidate.match(/https?:\/\/[^\s]+/i);
    if (match) return match[0];
  }
  return '';
}

export default function App() {
  const isOnline = useOnlineStatus();
  const { hasUpdate, updating, applyUpdate } = usePWAUpdate();
  const [activeTab, setActiveTab] = useState<TabId>('home');
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
  const [externalInspectUrl, setExternalInspectUrl] = useState('');
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [showUpdatesModal, setShowUpdatesModal] = useState(false);
  const [visitedTabs, setVisitedTabs] = useState<Record<TabId, boolean>>({
    home: true,
    download: false,
    library: false,
  });
  const [hasUnseenChangelog, setHasUnseenChangelog] = useState(() => {
    try {
      return localStorage.getItem(CHANGELOG_STORAGE_KEY) !== APP_VERSION;
    } catch {
      return true;
    }
  });

  const handleOpenUpdates = useCallback(() => {
    setShowUpdatesModal(true);
    setHasUnseenChangelog(false);
    try {
      localStorage.setItem(CHANGELOG_STORAGE_KEY, APP_VERSION);
    } catch {
      // Ignore storage quota/private mode errors
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const t = window.setTimeout(() => setToastMessage(null), 4000);
    return () => window.clearTimeout(t);
  }, [toastMessage]);

  useEffect(() => {
    let cancelled = false;
    const sharedUrl = extractSharedUrlFromLocation();
    if (sharedUrl) {
      setExternalInspectUrl(sharedUrl);
      setActiveTab('download');
      setPreference('activeTab', 'download').catch(() => {});
      window.history.replaceState({}, '', window.location.pathname || '/');
    }

    (async () => {
      const [savedTab, savedJobs, savedLibrary] = await Promise.all([
        getPreference<TabId>('activeTab', 'home'),
        getAllJobs(),
        getAllLibraryItems(),
      ]);
      if (cancelled) return;
      if (!sharedUrl) {
        setActiveTab(savedTab);
        setVisitedTabs((prev) => ({ ...prev, [savedTab]: true }));
      } else {
        setVisitedTabs((prev) => ({ ...prev, download: true }));
      }
      setJobs(
        savedJobs.map((j) =>
          j.status === 'downloading' || j.status === 'processing'
            ? { ...j, status: 'paused', speedBps: 0 }
            : j
        )
      );
      setLibraryItems(savedLibrary);
    })();

    const unsubscribeSync = subscribeStorageSync((event) => {
      if (cancelled) return;

      if (event.scope === 'library') {
        if (event.action === 'delete') {
          setLibraryItems((prev) => prev.filter((item) => item.id !== event.id));
          return;
        }
        void getLibraryItem(event.id).then((item) => {
          if (cancelled || !item) return;
          setLibraryItems((prev) => {
            const without = prev.filter((i) => i.id !== item.id);
            return [item, ...without].sort((a, b) => b.createdAt - a.createdAt);
          });
        });
        return;
      }

      if (event.scope === 'jobs') {
        if (event.action === 'delete') {
          setJobs((prev) => prev.filter((j) => j.id !== event.id));
          return;
        }
        void getJob(event.id).then((job) => {
          if (cancelled || !job) return;
          setJobs((prev) => {
            const without = prev.filter((j) => j.id !== job.id);
            return [job, ...without].sort((a, b) => b.createdAt - a.createdAt);
          });
        });
      }
    });

    return () => {
      cancelled = true;
      unsubscribeSync();
      cleanupAllActiveDownloads();
    };
  }, []);

  const handleTabChange = (tab: TabId) => {
    setActiveTab(tab);
    setVisitedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
    setPreference('activeTab', tab).catch(() => {});
  };

  const handleJobUpdate = useCallback((updatedJob: DownloadJob) => {
    setJobs((prev) => {
      const exists = prev.some((j) => j.id === updatedJob.id);
      if (!exists) return [updatedJob, ...prev];
      return prev.map((j) => (j.id === updatedJob.id ? updatedJob : j));
    });
  }, []);

  const handleJobCompleted = useCallback(
    (item: LibraryItem, jobId: string) => {
      setJobs((prev) => prev.filter((j) => j.id !== jobId));
      setLibraryItems((prev) => [item, ...prev]);
      showToast(`اكتمل تحميل "${item.title}" وتم حفظه في السجل.`);
    },
    [showToast]
  );

  const launchDownloadJob = useCallback(
    (job: DownloadJob) => {
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      startOrResumeDownload(job, {
        onJobUpdate: handleJobUpdate,
        onJobCompleted: handleJobCompleted,
      });
    },
    [handleJobUpdate, handleJobCompleted]
  );

  const handleStartFromDownloader = ({
    media,
    format,
    trim,
  }: {
    media: InspectedMedia;
    format: MediaFormat;
    trim: TrimOptions;
  }) => {
    const job: DownloadJob = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url: media.webpage_url,
      directUrl: format.directUrl,
      ext: format.ext || (format.mode === 'audio' ? 'mp3' : 'mp4'),
      bitrate: format.bitrate ? String(format.bitrate) : '192',
      clientHint: format.clientHint,
      cookieToken: format.cookieToken,
      title: media.title,
      qualityLabel: format.label,
      mode: format.mode,
      mediaType: format.mode,
      thumbnail: media.thumbnail,
      duration: media.duration,
      totalBytes: format.filesize,
      downloadedBytes: 0,
      speedBps: 0,
      status: 'downloading',
      trim,
      ffmpegProgress: 0,
      createdAt: Date.now(),
    };
    launchDownloadJob(job);
    showToast(`بدأ تحميل "${media.title}" (${format.label})`);
  };

  const handleDirectAssetDownload = useCallback(
    (asset: ScannedMediaAsset, pageUrl: string) => {
      const mode = asset.kind === 'image' ? 'image' : 'video';
      const job: DownloadJob = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        url: pageUrl,
        directUrl: asset.url,
        ext: asset.ext || (mode === 'image' ? 'jpg' : 'mp4'),
        bitrate: '192',
        clientHint: 'default',
        title: asset.title,
        qualityLabel: 'الجودة الأصلية الأعلى',
        mode,
        mediaType: mode,
        thumbnail: mode === 'image' ? asset.url : null,
        duration: 0,
        totalBytes: asset.filesize,
        downloadedBytes: 0,
        speedBps: 0,
        status: 'downloading',
        trim: { enabled: false, startSec: 0, endSec: 0 },
        ffmpegProgress: 0,
        createdAt: Date.now(),
      };
      launchDownloadJob(job);
      handleTabChange('download');
      showToast(`بدأ تحميل "${asset.title}"`);
    },
    [launchDownloadJob, showToast]
  );

  const handlePauseJob = (jobId: string) => {
    setJobs((prev) =>
      prev.map((j) =>
        j.id === jobId ? { ...j, status: 'paused', speedBps: 0 } : j
      )
    );
    pauseDownloadJob(jobId);
  };

  const handleResumeJob = (job: DownloadJob) => {
    startOrResumeDownload(job, {
      onJobUpdate: handleJobUpdate,
      onJobCompleted: handleJobCompleted,
    });
  };

  const handleCancelJob = async (jobId: string) => {
    const prevSnapshot = jobs;
    setJobs((prev) => prev.filter((j) => j.id !== jobId));
    try {
      await cancelDownloadJob(jobId);
    } catch {
      setJobs(prevSnapshot);
      showToast('تعذر إلغاء المهمة من قاعدة البيانات المحلية.');
    }
  };

  const handleDeleteLibraryItem = async (id: string) => {
    const prevSnapshot = libraryItems;
    setLibraryItems((prev) => prev.filter((i) => i.id !== id));
    showToast('تم حذف الملف من التخزين المحلي.');
    try {
      await deleteLibraryItem(id);
    } catch {
      setLibraryItems(prevSnapshot);
      showToast('تعذر حذف الملف من قاعدة البيانات المحلية.');
    }
  };

  const activeJobCount = jobs.filter(
    (j) => j.status === 'downloading' || j.status === 'processing'
  ).length;

  return (
    <div
      dir="rtl"
      className="min-h-screen flex flex-col overflow-x-hidden pb-[calc(5.5rem+env(safe-area-inset-bottom))]"
    >
      <header className="border-b border-sky-400/15 bg-[#060d1f]/75 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-3 sm:px-4 py-2.5 sm:py-3 flex flex-wrap items-center justify-between gap-2 sm:gap-6">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              handleTabChange('home');
            }}
            className="text-lg sm:text-xl font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            ميديا سيف برو
          </a>

          <nav
            aria-label="التنقل الرئيسي"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-300"
          >
            <button
              type="button"
              onClick={() => handleTabChange('home')}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'home'
                  ? 'border-sky-400 text-white'
                  : 'border-transparent hover:text-white'
              }`}
            >
              الرئيسية
            </button>
            <button
              type="button"
              onClick={() => handleTabChange('download')}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'download'
                  ? 'border-sky-400 text-white'
                  : 'border-transparent hover:text-white'
              }`}
            >
              تحميل
            </button>
            <button
              type="button"
              onClick={() => handleTabChange('library')}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'library'
                  ? 'border-sky-400 text-white'
                  : 'border-transparent hover:text-white'
              }`}
            >
              السجل
            </button>
          </nav>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            <button
              type="button"
              onClick={handleOpenUpdates}
              aria-label="Update - عرض التعديلات الجديدة"
              className="relative min-h-[44px] px-3 sm:px-3.5 rounded-xl border border-sky-400/40 bg-sky-500/15 text-sky-100 hover:bg-sky-500/25 active:scale-[0.98] transition-all text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Sparkles className="w-4 h-4 text-sky-300 shrink-0" />
              <span>Update</span>
              {(hasUnseenChangelog || hasUpdate) && (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 -left-1 h-2.5 w-2.5 rounded-full bg-amber-400 ring-2 ring-[#060d1f]"
                />
              )}
            </button>
            {hasUpdate && (
              <button
                type="button"
                onClick={applyUpdate}
                disabled={updating}
                className="min-h-[44px] px-3 sm:px-3.5 rounded-xl border border-amber-400/55 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 active:scale-[0.98] transition-all text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-65"
              >
                {updating ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : (
                  <RefreshCw className="w-4 h-4 shrink-0" />
                )}
                <span>{updating ? 'جاري التحديث...' : 'يوجد تحديث'}</span>
              </button>
            )}
            <PWAInstallButton />
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 pt-4 space-y-5">
        {!isOnline && (
          <div className="fluent-glass rounded-2xl p-3 border-amber-400/35 bg-amber-950/25 flex items-center gap-2.5 text-xs sm:text-sm text-amber-200">
            <WifiOff className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              أنت في وضع عدم الاتصال (Offline) — يمكنك تشغيل وحفظ ومشاركة ملفاتك
              المحفوظة في السجل بدون إنترنت.
            </span>
          </div>
        )}

        {visitedTabs.home && (
          <div className={activeTab === 'home' ? 'block' : 'hidden'}>
            <Suspense fallback={<TabFallback />}>
              <HomeBrowserTab
                onDirectAssetDownload={handleDirectAssetDownload}
                onOpenDirectUrl={(url) => {
                  setExternalInspectUrl(url);
                  handleTabChange('download');
                }}
              />
            </Suspense>
          </div>
        )}

        {visitedTabs.download && (
          <div className={activeTab === 'download' ? 'block' : 'hidden'}>
            <Suspense fallback={<TabFallback />}>
              <DownloaderTab
                externalUrl={externalInspectUrl}
                onClearExternalUrl={() => setExternalInspectUrl('')}
                jobs={jobs}
                onStartDownload={handleStartFromDownloader}
                onPauseJob={handlePauseJob}
                onResumeJob={handleResumeJob}
                onCancelJob={handleCancelJob}
              />
            </Suspense>
          </div>
        )}

        {activeTab === 'library' && (
          <Suspense fallback={<TabFallback />}>
            <LibraryTab
              items={libraryItems}
              onDeleteItem={handleDeleteLibraryItem}
              onNotify={showToast}
            />
          </Suspense>
        )}

        <footer className="pt-6 pb-4 border-t border-sky-400/15 text-center text-xs text-slate-400 font-mono-tech">
          <span>Developed by Amir Lamay | Offline Media Engine</span>
          <span className="mx-2 text-sky-400/50">·</span>
          <span className="text-sky-300 font-semibold">v{APP_VERSION}</span>
        </footer>
      </main>

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom))] left-4 right-4 sm:left-6 sm:right-auto sm:max-w-sm z-40 fluent-glass rounded-2xl p-3.5 border-sky-400/45 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="text-xs text-slate-100 leading-snug">
              {toastMessage}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            aria-label="إغلاق التنبيه"
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <nav
        aria-label="شريط التنقل السفلي"
        className="fixed bottom-0 left-0 right-0 z-40 fluent-nav-bar pb-[env(safe-area-inset-bottom)]"
      >
        <div className="max-w-3xl mx-auto grid grid-cols-3 items-center h-16">
          <button
            type="button"
            onClick={() => handleTabChange('home')}
            className={`h-full min-h-[44px] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
              activeTab === 'home'
                ? 'text-sky-400'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Home className="w-5 h-5" />
            <span className="text-[11px] font-semibold">الرئيسية</span>
          </button>

          <button
            type="button"
            onClick={() => handleTabChange('download')}
            className={`h-full min-h-[44px] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
              activeTab === 'download'
                ? 'text-sky-400'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <DownloadCloud className="w-5 h-5" />
            <span className="text-[11px] font-semibold">
              تحميل{activeJobCount > 0 ? ` (${activeJobCount})` : ''}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleTabChange('library')}
            className={`h-full min-h-[44px] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
              activeTab === 'library'
                ? 'text-sky-400'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <FolderHeart className="w-5 h-5" />
            <span className="text-[11px] font-semibold">
              السجل{libraryItems.length > 0 ? ` (${libraryItems.length})` : ''}
            </span>
          </button>
        </div>
      </nav>
      {showUpdatesModal && (
        <Suspense fallback={null}>
          <UpdatesModal
            isOpen={showUpdatesModal}
            onClose={() => setShowUpdatesModal(false)}
            hasUpdate={hasUpdate}
            updating={updating}
            onApplyUpdate={applyUpdate}
          />
        </Suspense>
      )}
    </div>
  );
}
