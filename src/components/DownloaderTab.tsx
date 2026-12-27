import React, { useEffect, useRef, useState } from 'react';
import {
  ClipboardPaste,
  Download,
  Film,
  Loader2,
  Music,
  Pause,
  Play,
  Scissors,
  Search,
  Trash2,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Image as ImageIcon,
  Info,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import {
  ExtractionError,
  extractMediaUrl,
  resetPlatformCircuit,
  type DiagnosticCode,
} from '../services/extractorApi';
import {
  formatBytes,
  formatDuration,
  formatSpeed,
  isSafeHttpsUrl,
  isSafeYouTubeEmbedUrl,
  isValidHttpUrl,
} from '../utils/formatters';
import type {
  DownloadJob,
  InspectedMedia,
  MediaFormat,
  TrimOptions,
} from '../types/media';

interface DownloaderTabProps {
  externalUrl: string;
  onClearExternalUrl: () => void;
  jobs: DownloadJob[];
  onStartDownload: (params: {
    media: InspectedMedia;
    format: MediaFormat;
    trim: TrimOptions;
  }) => void;
  onPauseJob: (jobId: string) => void;
  onResumeJob: (job: DownloadJob) => void;
  onCancelJob: (jobId: string) => void;
}

const DRAFT_URL_STORAGE_KEY = 'mediasafe-draft-url-v1';

function isYouTubeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtu.be' ||
      host.endsWith('.youtu.be')
    );
  } catch {
    return false;
  }
}

export const DownloaderTab: React.FC<DownloaderTabProps> = ({
  externalUrl,
  onClearExternalUrl,
  jobs,
  onStartDownload,
  onPauseJob,
  onResumeJob,
  onCancelJob,
}) => {
  const [urlInput, setUrlInput] = useState(() => {
    try {
      return window.sessionStorage.getItem(DRAFT_URL_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [inspecting, setInspecting] = useState(false);
  const [inspectStatus, setInspectStatus] = useState('جاري جلب الجودات المتاحة...');
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectDiagnosticCode, setInspectDiagnosticCode] =
    useState<DiagnosticCode | null>(null);
  const [clipboardHint, setClipboardHint] = useState<string | null>(null);
  const [youtubeNoticeUrl, setYoutubeNoticeUrl] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedMedia | null>(null);
  const [selectedFormatId, setSelectedFormatId] = useState<string>('');
  const [thumbFailed, setThumbFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const lastInspectedUrlRef = useRef<string>('');
  const requestSeqRef = useRef(0);

  // Precision segment trimmer state
  const [trimExpanded, setTrimExpanded] = useState(false);
  const [trimEnabled, setTrimEnabled] = useState(false);
  const [startSec, setStartSec] = useState(0);
  const [endSec, setEndSec] = useState(0);
  const [shortcutInfoOpen, setShortcutInfoOpen] = useState(false);

  const normalizePastedOrTypedUrl = (raw: string): string => {
    const trimmed = raw.trim();
    const urlMatch = trimmed.match(/https?:\/\/[^\s]+/i);
    return urlMatch ? urlMatch[0] : trimmed;
  };

  const cancelDebounce = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  const runInspect = async (targetUrl: string, allowYouTubeManual = false) => {
    cancelDebounce();
    const cleaned = normalizePastedOrTypedUrl(targetUrl);
    if (!isValidHttpUrl(cleaned)) {
      setInspectError('يرجى إدخال رابط صحيح يبدأ بـ http:// أو https://');
      return;
    }

    if (isYouTubeUrl(cleaned) && !allowYouTubeManual) {
      lastInspectedUrlRef.current = cleaned;
      setInspecting(false);
      setInspectError(null);
      setInspectDiagnosticCode(null);
      setClipboardHint(null);
      setInspected(null);
      setYoutubeNoticeUrl(cleaned);
      return;
    }

    const seq = ++requestSeqRef.current;
    lastInspectedUrlRef.current = cleaned;
    setInspecting(true);
    setInspectStatus('جاري جلب الجودات المتاحة...');
    setInspectError(null);
    setInspectDiagnosticCode(null);
    setClipboardHint(null);
    setYoutubeNoticeUrl(null);
    setInspected(null);
    setThumbFailed(false);

    try {
      const data = await extractMediaUrl(cleaned, (statusMsg) => {
        if (seq === requestSeqRef.current) {
          setInspectStatus(statusMsg);
        }
      });
      if (seq !== requestSeqRef.current) return;

      if (
        (!data.formats || data.formats.length === 0) &&
        !data.metadataOnly &&
        !data.embedUrl
      ) {
        setInspectError(
          'لم يعثر الخادم على أي جودات فيديو أو صوت قابلة للتحميل من هذا الرابط.'
        );
        return;
      }

      setInspected(data);
      const firstFormat = data.formats[0];
      setSelectedFormatId(firstFormat ? firstFormat.id : '');

      const dur = Math.max(0, Math.floor(data.duration || 0));
      setStartSec(0);
      setEndSec(dur);
      setTrimEnabled(false);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof ExtractionError) {
        setInspectDiagnosticCode(err.diagnosticCode ?? null);
        setInspectError(err.message);
      } else {
        setInspectDiagnosticCode(null);
        setInspectError(
          err instanceof Error ? err.message : 'تعذر استخراج بيانات الرابط.'
        );
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setInspecting(false);
      }
    }
  };

  useEffect(() => {
    if (externalUrl) {
      const cleaned = normalizePastedOrTypedUrl(externalUrl);
      setUrlInput(cleaned);
      void runInspect(cleaned);
      onClearExternalUrl();
    }
  }, [externalUrl, onClearExternalUrl]);

  // Trigger 3: Debounced auto-extract (600ms) when user types or edits a valid http/https URL
  useEffect(() => {
    cancelDebounce();
    const cleaned = normalizePastedOrTypedUrl(urlInput);
    if (!isValidHttpUrl(cleaned)) return;
    if (cleaned === lastInspectedUrlRef.current) return;

    debounceTimerRef.current = window.setTimeout(() => {
      void runInspect(cleaned);
    }, 600);

    return () => cancelDebounce();
  }, [urlInput]);

  useEffect(() => {
    return () => cancelDebounce();
  }, []);

  useEffect(() => {
    try {
      if (urlInput.trim()) {
        window.sessionStorage.setItem(DRAFT_URL_STORAGE_KEY, urlInput);
      } else {
        window.sessionStorage.removeItem(DRAFT_URL_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors in restricted browsers
    }
  }, [urlInput]);

  // Trigger 1: Direct onClick handler calling navigator.clipboard.readText() immediately for iOS gesture compliance
  const handlePasteClick = () => {
    setInspectError(null);
    setClipboardHint(null);

    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      inputRef.current?.focus();
      setClipboardHint('اضغط مطولاً داخل الخانة واختر لصق');
      return;
    }

    navigator.clipboard
      .readText()
      .then((text) => {
        const cleaned = normalizePastedOrTypedUrl(text || '');
        if (!cleaned) {
          inputRef.current?.focus();
          setClipboardHint('الحافظة فارغة — اضغط مطولاً داخل الخانة واختر لصق');
          return;
        }
        setUrlInput(cleaned);
        if (isValidHttpUrl(cleaned)) {
          void runInspect(cleaned);
        } else {
          setInspectError('النص المنسوخ لا يحتوي على رابط يبدأ بـ http:// أو https://');
        }
      })
      .catch(() => {
        inputRef.current?.focus();
        setClipboardHint('اضغط مطولاً داخل الخانة واختر لصق');
      });
  };

  // Trigger 2: Immediate auto-extract on direct paste into the input (onPaste)
  const handleInputPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pastedRaw = e.clipboardData?.getData('text') || '';
    const cleaned = normalizePastedOrTypedUrl(pastedRaw);
    if (!cleaned) return;

    if (isValidHttpUrl(cleaned)) {
      e.preventDefault();
      cancelDebounce();
      setUrlInput(cleaned);
      void runInspect(cleaned);
    }
  };

  const launchIosShortcut = (validUrl: string) => {
    const shortcutUrl = `shortcuts://run-shortcut?name=MediaSafe&input=text&text=${encodeURIComponent(
      validUrl
    )}`;
    window.location.href = shortcutUrl;
  };

  const handleShortcutHandoff = () => {
    setInspectError(null);
    setClipboardHint(null);

    const typed = normalizePastedOrTypedUrl(urlInput);
    if (typed) {
      if (isValidHttpUrl(typed)) {
        launchIosShortcut(typed);
      } else {
        setInspectError('يرجى إدخال رابط صحيح يبدأ بـ http:// أو https://');
        inputRef.current?.focus();
      }
      return;
    }

    if (
      !navigator.clipboard ||
      typeof navigator.clipboard.readText !== 'function'
    ) {
      inputRef.current?.focus();
      setClipboardHint('اضغط مطولاً داخل الخانة واختر لصق ثم أعد الضغط.');
      return;
    }

    navigator.clipboard
      .readText()
      .then((text) => {
        const cleaned = normalizePastedOrTypedUrl(text || '');
        if (!cleaned) {
          inputRef.current?.focus();
          setClipboardHint('يرجى إدخال رابط الفيديو أولاً أو نسخه إلى الحافظة.');
          return;
        }
        setUrlInput(cleaned);
        if (isValidHttpUrl(cleaned)) {
          launchIosShortcut(cleaned);
        } else {
          setInspectError(
            'النص المنسوخ لا يحتوي على رابط صحيح يبدأ بـ http:// أو https://'
          );
        }
      })
      .catch(() => {
        inputRef.current?.focus();
        setClipboardHint('اضغط مطولاً داخل الخانة واختر لصق ثم أعد الضغط.');
      });
  };

  const selectedFormat = inspected?.formats.find(
    (f) => f.id === selectedFormatId
  );

  const maxDuration = Math.max(0, Math.floor(inspected?.duration || 0));
  const trimValid =
    !trimEnabled ||
    (maxDuration > 0 &&
      startSec >= 0 &&
      endSec > startSec &&
      endSec <= maxDuration);

  const handleBeginDownload = () => {
    if (!inspected || !selectedFormat) return;
    if (!isSafeHttpsUrl(selectedFormat.directUrl)) {
      setInspectError('رابط هذه الجودة غير آمن (يجب أن يبدأ بـ https:// فقط).');
      return;
    }
    if (!trimValid) {
      setInspectError(
        'يجب أن تكون ثانية البداية أقل من ثانية النهاية وضمن مدة المقطع.'
      );
      return;
    }
    onStartDownload({
      media: inspected,
      format: selectedFormat,
      trim: {
        enabled: trimEnabled && selectedFormat.mode !== 'image',
        startSec,
        endSec,
      },
    });
  };

  return (
    <div className="space-y-5">
      {/* URL Input & Paste Card */}
      <section className="fluent-glass fluent-glass-interactive rounded-2xl p-4 sm:p-5 space-y-3">
        <div>
          <h2 className="text-lg font-bold text-white">
            استخراج الرابط واختيار الجودة
          </h2>
          <p className="mt-0.5 text-xs text-slate-300">
            الصق رابط تيك توك عام أو رابط وسائط مباشر (HTTPS) لاستخراج الجودات المتاحة.
            <span className="block mt-1 text-amber-300/90">
              تنبيه شفافية: الاستخراج السحابي المباشر يعمل لـ TikTok وX وPinterest وFacebook (الريلز العامة أساساً)، وبمسارات بديلة متعددة لـ Instagram، وبشكل تجريبي محدود الحصة لـ YouTube وقد تكون بعض جوداته من غير صوت ومُعلَّمة بذلك.
            </span>
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runInspect(urlInput);
          }}
          className="space-y-2.5"
        >
          <input
            ref={inputRef}
            type="text"
            inputMode="url"
            dir="ltr"
            aria-label="رابط الفيديو"
            value={urlInput}
            onChange={(e) => {
              setUrlInput(e.target.value);
              if (!e.target.value.trim()) {
                lastInspectedUrlRef.current = '';
                setInspectError(null);
                setYoutubeNoticeUrl(null);
              } else if (!isYouTubeUrl(normalizePastedOrTypedUrl(e.target.value))) {
                setYoutubeNoticeUrl(null);
              }
            }}
            onPaste={handleInputPaste}
            placeholder="ضع رابط الفيديو هنا..."
            className="w-full min-h-[46px] rounded-xl bg-[#040916]/85 border border-sky-400/25 px-3.5 text-[16px] text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-sky-400 font-mono-tech"
          />

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={handlePasteClick}
              className="min-h-[44px] flex items-center justify-center gap-2 rounded-xl border border-sky-400/35 bg-sky-500/15 px-3 py-2 text-xs sm:text-sm font-semibold text-sky-200 hover:bg-sky-500/25 active:scale-[0.98] transition-all cursor-pointer"
            >
              <ClipboardPaste className="w-4 h-4 shrink-0" />
              <span>لصق</span>
            </button>

            <button
              type="submit"
              disabled={inspecting}
              className="min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-sky-500 px-3 py-2 text-xs sm:text-sm font-bold text-slate-950 hover:bg-sky-400 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50"
            >
              {inspecting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  <span>جاري الجلب...</span>
                </>
              ) : (
                <>
                  <Search className="w-4 h-4 shrink-0" />
                  <span>جلب الجودات</span>
                </>
              )}
            </button>
          </div>
        </form>

        {/* Direct iOS Shortcuts Handoff */}
        <div className="space-y-2 pt-0.5">
          <button
            type="button"
            onClick={handleShortcutHandoff}
            className="w-full min-h-[46px] flex items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500/15 px-3.5 py-2.5 text-xs sm:text-sm font-bold text-emerald-200 hover:bg-emerald-500/25 active:scale-[0.98] transition-all cursor-pointer"
          >
            <Smartphone className="w-4 h-4 text-emerald-300 shrink-0" />
            <Download className="w-4 h-4 text-emerald-300 shrink-0" />
            <span>تحميل عبر اختصار الآيفون (بدون حظر)</span>
          </button>

          <div className="rounded-xl border border-sky-400/15 bg-[#040916]/45 overflow-hidden">
            <button
              type="button"
              onClick={() => setShortcutInfoOpen((v) => !v)}
              aria-expanded={shortcutInfoOpen}
              className="w-full min-h-[40px] px-3 py-2 flex items-center justify-between gap-2 text-right text-xs text-slate-300 hover:text-sky-200 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Info className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span>طريقة إعداد اختصار الآيفون (MediaSafe)</span>
              </span>
              {shortcutInfoOpen ? (
                <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
              )}
            </button>
            {shortcutInfoOpen && (
              <p className="px-3 pb-3 pt-1 border-t border-sky-400/10 text-xs text-slate-300 leading-relaxed">
                أنشئ اختصاراً في تطبيق Shortcuts باسم MediaSafe يستقبل النص من
                المدخلات ليتم التحميل عبر إنترنت هاتفك مباشرة.
              </p>
            )}
          </div>
        </div>

        {inspecting && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border border-sky-400/35 bg-sky-950/35 p-3.5 space-y-3"
          >
            <div className="flex items-center gap-2.5 text-xs sm:text-sm font-semibold text-sky-200">
              <Loader2 className="w-4 h-4 animate-spin text-sky-400 shrink-0" />
              <span>{inspectStatus}</span>
            </div>
            <div className="flex flex-col sm:flex-row gap-3 animate-pulse">
              <div className="w-full sm:w-36 h-20 rounded-xl bg-sky-400/10 border border-sky-400/15 shrink-0" />
              <div className="flex-1 space-y-2 py-1">
                <div className="h-4 w-3/4 rounded bg-sky-400/15" />
                <div className="h-3 w-1/2 rounded bg-sky-400/10" />
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <div className="h-9 rounded-lg bg-sky-400/10" />
                  <div className="h-9 rounded-lg bg-sky-400/10" />
                </div>
              </div>
            </div>
          </div>
        )}

        {clipboardHint && (
          <div className="rounded-xl border border-sky-400/30 bg-sky-950/35 px-3 py-2.5 text-xs sm:text-sm text-sky-200">
            {clipboardHint}
          </div>
        )}

        {youtubeNoticeUrl && !inspecting && (
          <div
            role="status"
            className="rounded-xl border border-amber-400/45 bg-amber-950/35 p-3.5 text-xs sm:text-sm text-amber-100 space-y-3"
          >
            <div className="flex items-start gap-2.5">
              <Info className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1 leading-relaxed">
                <div className="font-bold text-amber-200">
                  تحميل يوتيوب غير مدعوم حالياً
                </div>
                <p>
                  تحميل فيديو يوتيوب بصيغة MP4 غير متاح حالياً عبر الخوادم السحابية،
                  ولذلك تم إيقاف المحاولات التلقائية لتجنب الانتظار والفشل المتكرر.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={youtubeNoticeUrl}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
                className="min-h-[44px] px-4 rounded-xl border border-sky-400/35 bg-sky-500/15 text-sky-200 text-xs sm:text-sm font-semibold hover:bg-sky-500/25 inline-flex items-center justify-center gap-2"
              >
                <ExternalLink className="w-4 h-4 shrink-0" />
                <span>فتح الفيديو في يوتيوب</span>
              </a>
              <button
                type="button"
                onClick={() => void runInspect(youtubeNoticeUrl, true)}
                className="min-h-[44px] px-4 rounded-xl border border-amber-400/35 bg-amber-500/15 text-amber-100 text-xs sm:text-sm font-semibold hover:bg-amber-500/25 inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4 shrink-0" />
                <span>تجربة جلب المعاينة يدوياً</span>
              </button>
            </div>
          </div>
        )}

        {inspectError && (
          <div
            role="alert"
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-rose-500/50 bg-rose-950/55 p-3.5 text-xs sm:text-sm font-medium text-rose-100 shadow-[0_0_0_1px_rgba(244,63,94,0.2)]"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-bold text-rose-300">تعذر استخراج الجودات</div>
                <p className="leading-relaxed">{inspectError}</p>
              </div>
            </div>
            {isValidHttpUrl(normalizePastedOrTypedUrl(urlInput)) && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {inspectDiagnosticCode === 'all_providers_blocked' ? (
                  <button
                    type="button"
                    onClick={() => {
                      const cleaned = normalizePastedOrTypedUrl(urlInput);
                      resetPlatformCircuit(cleaned);
                      void runInspect(cleaned);
                    }}
                    disabled={inspecting}
                    className="min-h-[44px] px-4 rounded-xl border border-amber-400/50 bg-amber-500/20 text-amber-100 text-xs sm:text-sm font-bold hover:bg-amber-500/30 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className="w-4 h-4 shrink-0" />
                    <span>إعادة ضبط المسارات والمحاولة</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void runInspect(urlInput)}
                    disabled={inspecting}
                    className="min-h-[44px] px-4 rounded-xl border border-rose-400/45 bg-rose-500/20 text-rose-100 text-xs sm:text-sm font-bold hover:bg-rose-500/30 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className="w-4 h-4 shrink-0" />
                    <span>إعادة المحاولة</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Real Quality Selector & Official Metadata Preview Card */}
      {inspected &&
        (inspected.formats.length > 0 ||
          inspected.metadataOnly ||
          inspected.embedUrl) && (
        <section className="fluent-glass rounded-2xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="w-full sm:w-44 aspect-video rounded-xl overflow-hidden bg-slate-900 border border-sky-400/20 shrink-0 flex items-center justify-center">
              {inspected.thumbnail && !thumbFailed ? (
                <img
                  key={inspected.thumbnail}
                  src={inspected.thumbnail}
                  alt={inspected.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  onError={() => setThumbFailed(true)}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full bg-gradient-to-br from-[#081530] to-[#0f2b5c] flex items-center justify-center">
                  <Film className="w-8 h-8 text-sky-400/70" />
                </div>
              )}
            </div>

            <div className="flex-1 min-w-0 space-y-1.5">
              <h3 className="text-base font-bold text-white leading-snug line-clamp-2">
                {inspected.title}
              </h3>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
                <span>{inspected.uploader}</span>
                {inspected.duration > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tech text-sky-300">
                      {formatDuration(inspected.duration)}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="font-mono-tech text-slate-400">
                  {inspected.extractor}
                </span>
              </div>
            </div>
          </div>

          {inspected.formats.length === 0 ? (
            <div className="space-y-3">
              {inspected.embedUrl && isSafeYouTubeEmbedUrl(inspected.embedUrl) && (
                <div className="aspect-video w-full rounded-xl overflow-hidden border border-sky-400/25 bg-black">
                  <iframe
                    src={inspected.embedUrl}
                    title={inspected.title}
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    allowFullScreen
                    className="w-full h-full border-0"
                  />
                </div>
              )}

              <div
                role="status"
                className="flex items-start gap-2.5 rounded-xl border border-amber-400/40 bg-amber-950/35 p-3.5 text-xs sm:text-sm text-amber-100"
              >
                <Info className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-2 flex-1">
                  <p className="leading-relaxed">
                    {inspected.notice ||
                      'تم جلب البيانات الرسمية للفيديو بنجاح، بينما يقيّد يوتيوب سحب روابط البث المباشر (MP4) من خوادم السحابة.'}
                  </p>
                  <a
                    href={inspected.webpage_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                    className="min-h-[44px] px-4 rounded-xl border border-sky-400/35 bg-sky-500/15 text-sky-200 text-xs sm:text-sm font-semibold hover:bg-sky-500/25 inline-flex items-center justify-center gap-2"
                  >
                    <ExternalLink className="w-4 h-4 shrink-0" />
                    <span>فتح الفيديو في يوتيوب</span>
                  </a>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-300">
                الجودات الحقيقية المتاحة ({inspected.formats.length})
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {inspected.formats.map((fmt) => {
                const active = fmt.id === selectedFormatId;
                return (
                  <button
                    key={fmt.id}
                    type="button"
                    onClick={() => setSelectedFormatId(fmt.id)}
                    className={`min-h-[54px] rounded-xl p-3 text-right border transition-all flex items-center justify-between gap-2 cursor-pointer ${
                      active
                        ? 'bg-sky-500/20 border-sky-400 shadow-[0_0_0_1px_rgba(56,189,248,0.35)]'
                        : 'bg-[#040916]/60 border-sky-400/15 hover:border-sky-400/40'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {fmt.mode === 'audio' ? (
                        <Music className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : fmt.mode === 'image' ? (
                        <ImageIcon className="w-4 h-4 text-sky-400 shrink-0" />
                      ) : (
                        <Film className="w-4 h-4 text-sky-400 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="text-xs sm:text-sm font-bold text-white truncate">
                          {fmt.label}
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono-tech truncate">
                          {[
                            fmt.ext.toUpperCase(),
                            fmt.fps ? `${fmt.fps}fps` : null,
                            fmt.vcodec && fmt.vcodec !== 'none'
                              ? fmt.vcodec.split('.')[0]
                              : null,
                            fmt.mode === 'video' && fmt.acodec === 'none'
                              ? 'بدون صوت'
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      </div>
                    </div>

                    <div className="font-mono-tech text-xs font-semibold text-sky-300 shrink-0">
                      {formatBytes(fmt.filesize)}
                    </div>
                  </button>
                );
              })}
              </div>
              {selectedFormat?.mode === 'video' && selectedFormat.acodec === 'none' && (
                <p
                  role="status"
                  aria-live="polite"
                  className="text-xs text-amber-200 bg-amber-950/35 border border-amber-400/35 rounded-xl px-3 py-2"
                >
                  تنبيه: هذه الجودة تحتوي على صورة فقط بدون صوت. اختر جودة أخرى أو حمل الصوت بشكل منفصل إن توفّر.
                </p>
              )}
            </div>
          )}

          {/* Precision Segment Trimming Panel */}
          {inspected.formats.length > 0 &&
            selectedFormat?.mode !== 'image' &&
            maxDuration > 1 && (
            <div className="rounded-xl border border-sky-400/20 bg-[#040916]/55 overflow-hidden">
              <button
                type="button"
                onClick={() => setTrimExpanded((v) => !v)}
                className="w-full min-h-[46px] px-3.5 py-2.5 flex items-center justify-between gap-2 text-right hover:bg-sky-500/10 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-sky-200">
                  <Scissors className="w-4 h-4 text-sky-400 shrink-0" />
                  <span>قص جزء محدد من الفيديو أو الصوت</span>
                </div>
                {trimExpanded ? (
                  <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                )}
              </button>

              {trimExpanded && (
                <div className="p-3.5 pt-2 border-t border-sky-400/15 space-y-4">
                  <label className="flex items-center justify-between gap-3 cursor-pointer min-h-[44px]">
                    <span className="text-xs sm:text-sm text-slate-200">
                      تفعيل القص المحلي بالثانية (على الجهاز)
                    </span>
                    <input
                      type="checkbox"
                      checked={trimEnabled}
                      onChange={(e) => setTrimEnabled(e.target.checked)}
                      className="w-5 h-5 accent-sky-400 cursor-pointer"
                    />
                  </label>
                  <p className="text-[11px] text-amber-200/90 leading-relaxed">
                    ملاحظة: عند تفعيل القص أو تحويل الصوت يتم تحميل محرك المعالجة المحلي (~31 ميجابايت) لمرة واحدة فقط عند الطلب، ولا يُحمَّل عند فتح التطبيق.
                  </p>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs font-mono-tech text-sky-300">
                      <span>
                        البداية: {formatDuration(startSec)} ({startSec}s)
                      </span>
                      <span>
                        النهاية: {formatDuration(endSec)} ({endSec}s)
                      </span>
                    </div>

                    <div className="relative h-8 flex items-center" dir="ltr">
                      <div className="w-full h-1.5 rounded-full bg-slate-800 relative overflow-hidden">
                        <div
                          className="h-full bg-sky-400 absolute"
                          style={{
                            left: `${(startSec / maxDuration) * 100}%`,
                            width: `${Math.max(
                              0,
                              ((endSec - startSec) / maxDuration) * 100
                            )}%`,
                          }}
                        />
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={maxDuration}
                        value={startSec}
                        onChange={(e) => {
                          const v = Math.min(
                            Number(e.target.value),
                            Math.max(0, endSec - 1)
                          );
                          setStartSec(v);
                          if (!trimEnabled) setTrimEnabled(true);
                        }}
                        aria-label="ثانية البداية"
                        className="range-thumb-input absolute inset-0 w-full h-full"
                      />
                      <input
                        type="range"
                        min={0}
                        max={maxDuration}
                        value={endSec}
                        onChange={(e) => {
                          const v = Math.max(
                            Number(e.target.value),
                            Math.min(maxDuration, startSec + 1)
                          );
                          setEndSec(v);
                          if (!trimEnabled) setTrimEnabled(true);
                        }}
                        aria-label="ثانية النهاية"
                        className="range-thumb-input absolute inset-0 w-full h-full"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="block text-xs text-slate-300">
                        ثانية البداية (Start)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={Math.max(0, endSec - 1)}
                        value={startSec}
                        onChange={(e) => {
                          const val = Math.max(
                            0,
                            Math.min(Number(e.target.value) || 0, endSec - 1)
                          );
                          setStartSec(val);
                          setTrimEnabled(true);
                        }}
                        className="w-full min-h-[44px] rounded-xl bg-slate-950/90 border border-sky-400/25 px-3 text-[16px] font-mono-tech text-white focus:outline-none focus:border-sky-400"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-slate-300">
                        ثانية النهاية (End)
                      </label>
                      <input
                        type="number"
                        min={Math.min(maxDuration, startSec + 1)}
                        max={maxDuration}
                        value={endSec}
                        onChange={(e) => {
                          const val = Math.min(
                            maxDuration,
                            Math.max(Number(e.target.value) || 0, startSec + 1)
                          );
                          setEndSec(val);
                          setTrimEnabled(true);
                        }}
                        className="w-full min-h-[44px] rounded-xl bg-slate-950/90 border border-sky-400/25 px-3 text-[16px] font-mono-tech text-white focus:outline-none focus:border-sky-400"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {inspected.formats.length > 0 && (
            <button
              type="button"
              onClick={handleBeginDownload}
              disabled={!selectedFormat || !trimValid}
              className="w-full min-h-[48px] rounded-xl bg-sky-500 text-slate-950 text-sm font-bold hover:bg-sky-400 active:scale-[0.99] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <Download className="w-5 h-5 shrink-0" />
              <span>
                {trimEnabled && selectedFormat?.mode !== 'image'
                  ? 'بدء التحميل والقص على الجهاز'
                  : 'بدء التحميل الآن'}
              </span>
            </button>
          )}
        </section>
      )}

      {/* Resumable Download Manager */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-white">
            مدير التحميلات (إيقاف واستكمال)
          </h3>
          <span className="text-xs font-mono-tech text-slate-400">
            {jobs.length} مهام
          </span>
        </div>

        {jobs.length === 0 ? (
          <div className="fluent-glass rounded-2xl p-6 text-center text-xs sm:text-sm text-slate-400">
            لا توجد تحميلات نشطة أو متوقفة مؤقتاً حالياً.
          </div>
        ) : (
          <div className="space-y-3">
            {jobs.map((job) => {
              const pct =
                job.status === 'processing'
                  ? job.ffmpegProgress
                  : job.totalBytes && job.totalBytes > 0
                  ? Math.min(
                      100,
                      Math.round((job.downloadedBytes / job.totalBytes) * 100)
                    )
                  : 0;

              return (
                <div
                  key={job.id}
                  className="fluent-glass rounded-2xl p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <h4 className="text-sm font-bold text-white truncate">
                        {job.title}
                      </h4>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
                        <span>{job.qualityLabel}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {job.status === 'downloading'
                            ? 'جاري التحميل'
                            : job.status === 'paused'
                            ? 'متوقف مؤقتاً'
                            : job.status === 'processing'
                            ? 'جاري القص/التحويل على الجهاز'
                            : 'توقف بسبب خطأ'}
                        </span>
                      </div>
                    </div>
                    <div className="font-mono-tech text-sm font-bold text-sky-300 shrink-0">
                      {pct}%
                    </div>
                  </div>

                  <div className="w-full h-2.5 rounded-full bg-slate-900 overflow-hidden border border-sky-400/20">
                    <div
                      className={`h-full transition-all duration-150 ${
                        job.status === 'processing'
                          ? 'bg-emerald-400'
                          : job.status === 'error'
                          ? 'bg-rose-400'
                          : 'bg-sky-400'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-tech text-slate-300">
                    <span>
                      {formatBytes(job.downloadedBytes)} /{' '}
                      {job.totalBytes
                        ? formatBytes(job.totalBytes)
                        : 'جاري الحساب'}
                    </span>
                    {job.status === 'downloading' && (
                      <span className="text-sky-300">
                        {formatSpeed(job.speedBps)}
                      </span>
                    )}
                  </div>

                  {job.errorMessage && (
                    <div className="space-y-2">
                      <p className="text-xs text-rose-300 leading-relaxed">
                        {job.errorMessage}
                      </p>
                      {job.status === 'error' && isSafeHttpsUrl(job.directUrl) && (
                        <a
                          href={job.directUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          referrerPolicy="no-referrer"
                          download
                          className="min-h-[44px] w-full rounded-xl border border-sky-400/40 bg-sky-500/15 px-3 text-xs font-bold text-sky-200 hover:bg-sky-500/25 inline-flex items-center justify-center gap-2 transition-colors"
                        >
                          <ExternalLink className="w-4 h-4 shrink-0" />
                          <span>تحميل مباشر من المصدر</span>
                        </a>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 pt-1">
                    {job.status === 'downloading' ? (
                      <button
                        type="button"
                        onClick={() => onPauseJob(job.id)}
                        className="min-h-[44px] flex items-center justify-center gap-2 rounded-xl border border-amber-400/40 bg-amber-500/15 px-3 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                      >
                        <Pause className="w-4 h-4 shrink-0" />
                        <span>إيقاف مؤقت</span>
                      </button>
                    ) : job.status === 'paused' || job.status === 'error' ? (
                      <button
                        type="button"
                        onClick={() => onResumeJob(job)}
                        className="min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 text-xs font-bold text-slate-950 hover:bg-emerald-400 cursor-pointer"
                      >
                        <Play className="w-4 h-4 shrink-0" />
                        <span>استكمال</span>
                      </button>
                    ) : (
                      <div className="min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-slate-900/60 text-xs text-emerald-300">
                        <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                        <span>معالجة محلية...</span>
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={() => onCancelJob(job.id)}
                      className="min-h-[44px] flex items-center justify-center gap-2 rounded-xl border border-rose-400/35 bg-rose-500/10 px-3 text-xs font-semibold text-rose-200 hover:bg-rose-500/20 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4 shrink-0" />
                      <span>إلغاء</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
