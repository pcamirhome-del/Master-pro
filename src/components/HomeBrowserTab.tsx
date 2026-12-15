import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Globe,
  LayoutGrid,
  RotateCw,
  ExternalLink,
} from 'lucide-react';
import { buildBrowseUrl } from '../services/extractorApi';
import { isValidHttpUrl } from '../utils/formatters';
import type { ProxyDownloadMessage } from '../types/media';
import {
  FacebookIcon,
  InstagramIcon,
  TikTokIcon,
  XTwitterIcon,
  YouTubeIcon,
} from './PlatformIcons';

interface PlatformItem {
  id: string;
  nameAr: string;
  subtitle: string;
  url: string;
  accentClass: string;
  icon: React.ReactNode;
}

const PLATFORMS: PlatformItem[] = [
  {
    id: 'youtube',
    nameAr: 'يوتيوب',
    subtitle: 'YouTube',
    url: 'https://m.youtube.com',
    accentClass: 'text-rose-400',
    icon: <YouTubeIcon className="w-7 h-7" />,
  },
  {
    id: 'facebook',
    nameAr: 'فيسبوك',
    subtitle: 'Facebook',
    url: 'https://m.facebook.com',
    accentClass: 'text-blue-400',
    icon: <FacebookIcon className="w-7 h-7" />,
  },
  {
    id: 'tiktok',
    nameAr: 'تيك توك',
    subtitle: 'TikTok',
    url: 'https://www.tiktok.com',
    accentClass: 'text-cyan-300',
    icon: <TikTokIcon className="w-7 h-7" />,
  },
  {
    id: 'instagram',
    nameAr: 'إنستجرام',
    subtitle: 'Instagram',
    url: 'https://www.instagram.com',
    accentClass: 'text-pink-400',
    icon: <InstagramIcon className="w-7 h-7" />,
  },
  {
    id: 'twitter',
    nameAr: 'تويتر / X',
    subtitle: 'X Platform',
    url: 'https://x.com',
    accentClass: 'text-slate-100',
    icon: <XTwitterIcon className="w-7 h-7" />,
  },
];

interface HomeBrowserTabProps {
  onProxyDownload: (payload: ProxyDownloadMessage['payload']) => void;
  onOpenDirectUrl: (url: string) => void;
}

export const HomeBrowserTab: React.FC<HomeBrowserTabProps> = ({
  onProxyDownload,
  onOpenDirectUrl,
}) => {
  const [browserOpen, setBrowserOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [addressInput, setAddressInput] = useState('');
  const [customSiteInput, setCustomSiteInput] = useState('');
  const [customSiteError, setCustomSiteError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const currentUrl = historyIdx >= 0 ? history[historyIdx] : '';

  const navigateTo = (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    const normalized = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    if (!isValidHttpUrl(normalized)) {
      setCustomSiteError('الرجاء إدخال رابط موقع صحيح مثل https://example.com');
      return;
    }
    setCustomSiteError('');
    setHistory((prev) => {
      const next = prev.slice(0, historyIdx + 1);
      next.push(normalized);
      setHistoryIdx(next.length - 1);
      return next;
    });
    setAddressInput(normalized);
    setBrowserOpen(true);
  };

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (!event.data || typeof event.data !== 'object') return;
      if (
        event.data.type === 'MEDIASAFE_NAVIGATE' &&
        typeof event.data.url === 'string'
      ) {
        setAddressInput(event.data.url);
      }
      if (event.data.type === 'MEDIASAFE_START_DOWNLOAD' && event.data.payload) {
        onProxyDownload(event.data.payload);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onProxyDownload]);

  const handleBack = () => {
    if (historyIdx > 0) {
      const nextIdx = historyIdx - 1;
      setHistoryIdx(nextIdx);
      setAddressInput(history[nextIdx]);
    }
  };

  const handleForward = () => {
    if (historyIdx < history.length - 1) {
      const nextIdx = historyIdx + 1;
      setHistoryIdx(nextIdx);
      setAddressInput(history[nextIdx]);
    }
  };

  const handleReload = () => {
    setReloadNonce((n) => n + 1);
  };

  const handleAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!addressInput.trim()) return;
    navigateTo(addressInput);
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customSiteInput.trim()) {
      setCustomSiteError('أدخل عنوان الموقع الذي تريد تصفحه أولاً.');
      return;
    }
    navigateTo(customSiteInput);
  };

  if (browserOpen) {
    return (
      <div className="space-y-3">
        <div className="fluent-glass rounded-2xl p-3 space-y-2.5">
          {/* Max 4 buttons per row */}
          <div className="grid grid-cols-4 gap-1.5">
            <button
              type="button"
              onClick={handleBack}
              disabled={historyIdx <= 0}
              className="min-h-[44px] flex items-center justify-center gap-1 rounded-xl bg-slate-900/70 border border-sky-400/20 px-2 text-[11px] sm:text-xs font-medium text-slate-200 hover:border-sky-400/50 disabled:opacity-40 cursor-pointer break-words leading-tight"
            >
              <ArrowRight className="w-3.5 h-3.5 shrink-0" />
              <span>رجوع</span>
            </button>

            <button
              type="button"
              onClick={handleForward}
              disabled={historyIdx >= history.length - 1}
              className="min-h-[44px] flex items-center justify-center gap-1 rounded-xl bg-slate-900/70 border border-sky-400/20 px-2 text-[11px] sm:text-xs font-medium text-slate-200 hover:border-sky-400/50 disabled:opacity-40 cursor-pointer break-words leading-tight"
            >
              <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
              <span>تقدم</span>
            </button>

            <button
              type="button"
              onClick={handleReload}
              className="min-h-[44px] flex items-center justify-center gap-1 rounded-xl bg-slate-900/70 border border-sky-400/20 px-2 text-[11px] sm:text-xs font-medium text-slate-200 hover:border-sky-400/50 cursor-pointer break-words leading-tight"
            >
              <RotateCw className="w-3.5 h-3.5 shrink-0" />
              <span>تحديث</span>
            </button>

            <button
              type="button"
              onClick={() => setBrowserOpen(false)}
              className="min-h-[44px] flex items-center justify-center gap-1 rounded-xl bg-sky-500/15 border border-sky-400/40 px-2 text-[11px] sm:text-xs font-semibold text-sky-300 hover:bg-sky-500/25 cursor-pointer break-words leading-tight"
            >
              <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
              <span>رجوع للمنصات</span>
            </button>
          </div>

          <form onSubmit={handleAddressSubmit} className="flex items-center gap-2">
            <input
              type="url"
              dir="ltr"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder="https://..."
              className="flex-1 min-w-0 min-h-[44px] rounded-xl bg-[#040916]/80 border border-sky-400/25 px-3 text-[16px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 font-mono-tech"
            />
            <button
              type="submit"
              className="min-h-[44px] px-4 rounded-xl bg-sky-500 text-slate-950 text-xs font-bold hover:bg-sky-400 transition-colors shrink-0 cursor-pointer"
            >
              انتقال
            </button>
            <button
              type="button"
              onClick={() => onOpenDirectUrl(addressInput || currentUrl)}
              className="min-h-[44px] px-3 rounded-xl border border-emerald-400/35 bg-emerald-500/15 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/25 transition-colors shrink-0 cursor-pointer"
            >
              فحص مباشر
            </button>
          </form>
        </div>

        <div className="fluent-glass rounded-2xl overflow-hidden border-sky-400/25">
          <div className="px-3 py-2 border-b border-sky-400/15 flex items-center justify-between gap-2 text-xs text-slate-300">
            <span className="truncate">
              متصفح التطبيق المدمج · يظهر زر (تحميل ⬇️) بجانب الفيديوهات والصور
            </span>
          </div>
          <iframe
            key={`${currentUrl}-${reloadNonce}`}
            ref={iframeRef}
            title="متصفح المنصات المدمج"
            src={buildBrowseUrl(currentUrl)}
            sandbox="allow-forms allow-scripts allow-same-origin allow-popups"
            className="w-full h-[64vh] min-h-[420px] bg-slate-950 border-0"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <div>
          <h2 className="text-lg sm:text-xl font-bold text-white">
            بوابة المنصات والتصفح المدمج
          </h2>
          <p className="mt-1 text-xs sm:text-sm text-slate-300 leading-relaxed">
            افتح أي منصة مباشرة من متصفح الآيفون بدون إعدادات إضافية، مع زر
            تحميل عائم يلتقط الجودات الحقيقية بجانب كل فيديو وصورة.
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {PLATFORMS.map((platform) => (
            <button
              key={platform.id}
              type="button"
              onClick={() => navigateTo(platform.url)}
              className="fluent-glass fluent-glass-interactive min-h-[112px] rounded-2xl p-4 flex flex-col items-start justify-between text-right cursor-pointer active:scale-[0.98]"
            >
              <div className={`${platform.accentClass}`}>{platform.icon}</div>
              <div className="w-full pt-3">
                <div className="text-sm sm:text-base font-bold text-white">
                  {platform.nameAr}
                </div>
                <div className="text-[11px] text-slate-400 font-mono-tech">
                  {platform.subtitle}
                </div>
              </div>
            </button>
          ))}
        </div>
      </section>

      <section className="fluent-glass fluent-glass-interactive rounded-2xl p-4 sm:p-5 space-y-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
            <Globe className="w-6 h-6 text-sky-400" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white">
              متصفح لأي موقع خارجي
            </h3>
            <p className="text-xs text-slate-300">
              افتح أي صفحة ويب لاكتشاف الفيديوهات والصور القابلة للتحميل فوراً.
            </p>
          </div>
        </div>

        <form
          onSubmit={handleCustomSubmit}
          className="flex flex-col sm:flex-row gap-2"
        >
          <input
            type="text"
            dir="ltr"
            value={customSiteInput}
            onChange={(e) => setCustomSiteInput(e.target.value)}
            placeholder="https://example.com/video-page"
            className="flex-1 min-w-0 min-h-[44px] rounded-xl bg-[#040916]/80 border border-sky-400/25 px-3.5 text-[16px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 font-mono-tech"
          />
          <button
            type="submit"
            className="min-h-[44px] px-5 rounded-xl bg-sky-500 text-slate-950 text-sm font-bold hover:bg-sky-400 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer"
          >
            <ExternalLink className="w-4 h-4 shrink-0" />
            <span>فتح في المتصفح</span>
          </button>
        </form>

        {customSiteError && (
          <p className="text-xs text-rose-300">{customSiteError}</p>
        )}
      </section>
    </div>
  );
};
