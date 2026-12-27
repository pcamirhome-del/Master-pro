import React, { useRef, useState } from 'react';
import {
  AlertCircle,
  ClipboardPaste,
  Download,
  ExternalLink,
  Film,
  Globe,
  Image as ImageIcon,
  Loader2,
  Search,
  Sparkles,
} from 'lucide-react';
import { scanWebpageUrl } from '../services/extractorApi';
import { formatBytes, isSafeHttpsUrl, isValidHttpUrl } from '../utils/formatters';
import type { ScannedMediaAsset, WebpageScanResult } from '../types/media';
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
    subtitle: 'm.youtube.com',
    url: 'https://m.youtube.com',
    accentClass: 'text-rose-400',
    icon: <YouTubeIcon className="w-7 h-7" />,
  },
  {
    id: 'facebook',
    nameAr: 'فيسبوك',
    subtitle: 'mbasic.facebook.com',
    url: 'https://mbasic.facebook.com',
    accentClass: 'text-blue-400',
    icon: <FacebookIcon className="w-7 h-7" />,
  },
  {
    id: 'tiktok',
    nameAr: 'تيك توك',
    subtitle: 'tiktok.com',
    url: 'https://www.tiktok.com',
    accentClass: 'text-cyan-300',
    icon: <TikTokIcon className="w-7 h-7" />,
  },
  {
    id: 'instagram',
    nameAr: 'إنستجرام',
    subtitle: 'instagram.com',
    url: 'https://www.instagram.com',
    accentClass: 'text-pink-400',
    icon: <InstagramIcon className="w-7 h-7" />,
  },
  {
    id: 'twitter',
    nameAr: 'تويتر / X',
    subtitle: 'mobile.x.com',
    url: 'https://mobile.x.com',
    accentClass: 'text-slate-100',
    icon: <XTwitterIcon className="w-7 h-7" />,
  },
];

interface HomeBrowserTabProps {
  onOpenDirectUrl: (url: string) => void;
  onDirectAssetDownload: (asset: ScannedMediaAsset, pageUrl: string) => void;
}

function extractFirstUrl(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/https?:\/\/[^\s]+/i);
  return match ? match[0] : trimmed;
}

export const HomeBrowserTab: React.FC<HomeBrowserTabProps> = ({
  onOpenDirectUrl,
  onDirectAssetDownload,
}) => {
  const [quickInputOpen, setQuickInputOpen] = useState(false);
  const [quickUrl, setQuickUrl] = useState('');
  const [quickHint, setQuickHint] = useState<string | null>(null);
  const quickInputRef = useRef<HTMLInputElement | null>(null);

  const [scanInput, setScanInput] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<WebpageScanResult | null>(null);

  // Floating Quick-Fetch Bar: direct user-gesture clipboard read for iOS Safari / Chrome
  const handleQuickClipboardFetch = () => {
    setQuickHint(null);

    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      setQuickInputOpen(true);
      setQuickHint('اضغط مطولاً داخل الخانة واختر لصق');
      window.setTimeout(() => quickInputRef.current?.focus(), 50);
      return;
    }

    navigator.clipboard
      .readText()
      .then((text) => {
        const cleaned = extractFirstUrl(text || '');
        if (cleaned && isValidHttpUrl(cleaned)) {
          onOpenDirectUrl(cleaned);
          return;
        }
        setQuickInputOpen(true);
        setQuickHint(
          cleaned
            ? 'النص المنسوخ لا يبدأ بـ http:// أو https:// — الصق الرابط هنا:'
            : 'اضغط مطولاً داخل الخانة واختر لصق'
        );
        window.setTimeout(() => quickInputRef.current?.focus(), 50);
      })
      .catch(() => {
        setQuickInputOpen(true);
        setQuickHint('اضغط مطولاً داخل الخانة واختر لصق');
        window.setTimeout(() => quickInputRef.current?.focus(), 50);
      });
  };

  const handleQuickInputPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = extractFirstUrl(e.clipboardData?.getData('text') || '');
    if (pasted && isValidHttpUrl(pasted)) {
      e.preventDefault();
      onOpenDirectUrl(pasted);
    }
  };

  const handleQuickSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = extractFirstUrl(quickUrl);
    if (!isValidHttpUrl(cleaned)) {
      setQuickHint('يرجى لصق رابط صحيح يبدأ بـ http:// أو https://');
      return;
    }
    onOpenDirectUrl(cleaned);
  };

  const handleScanSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setScanError(null);

    const raw = scanInput.trim();
    if (!raw) {
      setScanError('أدخل رابط الصفحة الخارجية لفحص ملفات الفيديو والصور فيها.');
      return;
    }

    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!isValidHttpUrl(normalized)) {
      setScanError('الرابط غير صالح. مثال: https://example.com/article');
      return;
    }

    setScanning(true);
    setScanResult(null);
    try {
      const result = await scanWebpageUrl(normalized);
      setScanResult(result);
      if (!result.items || result.items.length === 0) {
        setScanError(
          'تم فتح الصفحة بنجاح ولكن لم يتم العثور على عناصر فيديو أو صور مباشرة قابلة للتحميل.'
        );
      }
    } catch (err) {
      setScanError(
        err instanceof Error ? err.message : 'تعذر فحص وسائط هذا الموقع.'
      );
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Floating Quick-Fetch Bar */}
      <section className="sticky top-2 z-30 fluent-glass rounded-2xl p-3.5 sm:p-4 border-sky-400/35 shadow-[0_12px_32px_rgba(2,8,23,0.65)] space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-500/20 border border-sky-400/35 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-sky-300" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-white truncate">
                الالتقاط السريع من الحافظة
              </h2>
              <p className="text-[11px] sm:text-xs text-slate-300 truncate">
                انسخ رابط أي فيديو أو استخدم زر المشاركة (Share) من الآيفون للجلب الفوري.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleQuickClipboardFetch}
            className="min-h-[44px] px-4 rounded-xl bg-sky-500 text-slate-950 text-xs sm:text-sm font-bold hover:bg-sky-400 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer"
          >
            <ClipboardPaste className="w-4 h-4 shrink-0" />
            <span>جلب الرابط المنسوخ فوراً</span>
          </button>
        </div>

        {quickInputOpen && (
          <form onSubmit={handleQuickSubmit} className="space-y-2 pt-1">
            {quickHint && (
              <p className="text-xs text-sky-200">{quickHint}</p>
            )}
            <div className="flex items-center gap-2">
              <input
                ref={quickInputRef}
                type="text"
                inputMode="url"
                dir="ltr"
                aria-label="رابط الفيديو السريع"
                value={quickUrl}
                onChange={(e) => setQuickUrl(e.target.value)}
                onPaste={handleQuickInputPaste}
                placeholder="https://..."
                className="flex-1 min-w-0 min-h-[44px] rounded-xl bg-[#040916]/90 border border-sky-400/35 px-3 text-[16px] text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-sky-400 font-mono-tech"
              />
              <button
                type="submit"
                className="min-h-[44px] px-4 rounded-xl bg-emerald-500 text-slate-950 text-xs sm:text-sm font-bold hover:bg-emerald-400 shrink-0 cursor-pointer"
              >
                جلب
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Fast Platform Launch Cards */}
      <section className="space-y-3">
        <div>
          <h3 className="text-base sm:text-lg font-bold text-white">
            بوابة المنصات السريعة
          </h3>
          <p className="mt-0.5 text-xs sm:text-sm text-slate-300 leading-relaxed">
            افتح المنصة مباشرة بأقصى سرعة في تبويب جديد بحسابك الشخصي، ثم انسخ
            رابط الفيديو أو شاركه مباشرة مع التطبيق.
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {PLATFORMS.map((platform) => (
            <a
              key={platform.id}
              href={platform.url}
              target="_blank"
              rel="noopener noreferrer"
              className="fluent-glass fluent-glass-interactive min-h-[112px] rounded-2xl p-4 flex flex-col items-start justify-between text-right active:scale-[0.98]"
            >
              <div className="w-full flex items-center justify-between gap-2">
                <span className={platform.accentClass}>{platform.icon}</span>
                <ExternalLink className="w-4 h-4 text-slate-400 shrink-0" />
              </div>
              <div className="w-full pt-3">
                <div className="text-sm sm:text-base font-bold text-white">
                  {platform.nameAr}
                </div>
                <div className="text-[11px] text-slate-400 font-mono-tech truncate">
                  {platform.subtitle}
                </div>
              </div>
            </a>
          ))}
        </div>
      </section>

      {/* Fast External Webpage Media Scanner */}
      <section className="fluent-glass fluent-glass-interactive rounded-2xl p-4 sm:p-5 space-y-3.5">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
            <Globe className="w-6 h-6 text-sky-400" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white">
              فاحص وسائط المواقع الخارجية
            </h3>
            <p className="text-xs text-slate-300">
              أدخل رابط أي صفحة ويب خفيفة لاستخراج الفيديوهات والصور القابلة
              للتحميل مباشرة بدون فتح متصفح بطيء.
            </p>
          </div>
        </div>

        <form
          onSubmit={handleScanSubmit}
          className="flex flex-col sm:flex-row gap-2"
        >
          <input
            type="text"
            inputMode="url"
            dir="ltr"
            aria-label="رابط الصفحة للفحص"
            value={scanInput}
            onChange={(e) => setScanInput(e.target.value)}
            placeholder="https://example.com/page"
            className="flex-1 min-w-0 min-h-[44px] rounded-xl bg-[#040916]/85 border border-sky-400/25 px-3.5 text-[16px] text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-sky-400 font-mono-tech"
          />
          <button
            type="submit"
            disabled={scanning}
            className="min-h-[44px] px-5 rounded-xl bg-sky-500 text-slate-950 text-xs sm:text-sm font-bold hover:bg-sky-400 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer disabled:opacity-50"
          >
            {scanning ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span>جاري الفحص...</span>
              </>
            ) : (
              <>
                <Search className="w-4 h-4 shrink-0" />
                <span>فحص وسائط الموقع</span>
              </>
            )}
          </button>
        </form>

        {scanning && (
          <div
            role="status"
            className="flex items-center gap-2.5 rounded-xl border border-sky-400/30 bg-sky-950/35 p-3 text-xs sm:text-sm text-sky-200"
          >
            <Loader2 className="w-4 h-4 animate-spin text-sky-400 shrink-0" />
            <span>جاري فحص الصفحة واكتشاف الفيديوهات والصور...</span>
          </div>
        )}

        {scanError && (
          <div
            role="alert"
            aria-live="polite"
            className="flex items-start gap-2.5 rounded-xl border border-rose-500/45 bg-rose-950/45 p-3 text-xs sm:text-sm text-rose-100"
          >
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{scanError}</span>
          </div>
        )}

        {scanResult && scanResult.items.length > 0 && (
          <div className="space-y-3 pt-1">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-300 border-t border-sky-400/15 pt-3">
              <span className="font-bold text-white truncate">
                {scanResult.title}
              </span>
              <span className="font-mono-tech text-sky-300 shrink-0">
                {scanResult.items.length} ملف مكتشف
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {scanResult.items.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-sky-400/20 bg-[#040916]/65 p-3 flex flex-col justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-16 h-12 rounded-lg bg-slate-900 border border-sky-400/15 overflow-hidden flex items-center justify-center shrink-0">
                      {item.kind === 'image' && isSafeHttpsUrl(item.url) ? (
                        <img
                          key={item.url}
                          src={item.url}
                          alt={item.title}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Film className="w-5 h-5 text-sky-400" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs sm:text-sm font-bold text-white truncate">
                        {item.kind === 'video' ? (
                          <Film className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                        ) : (
                          <ImageIcon className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        )}
                        <span className="truncate">{item.title}</span>
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono-tech truncate">
                        {item.ext.toUpperCase()}
                        {item.filesize ? ` · ${formatBytes(item.filesize)}` : ''}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onDirectAssetDownload(item, scanResult.pageUrl)
                      }
                      className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl bg-sky-500 text-slate-950 text-xs font-bold hover:bg-sky-400 cursor-pointer"
                    >
                      <Download className="w-4 h-4 shrink-0" />
                      <span>تحميل ⬇️</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenDirectUrl(item.url)}
                      className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl border border-sky-400/30 bg-sky-500/10 text-sky-200 text-xs font-semibold hover:bg-sky-500/20 cursor-pointer"
                    >
                      <Search className="w-4 h-4 shrink-0" />
                      <span>فحص الجودات</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
