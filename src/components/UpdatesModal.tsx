import { useEffect } from 'react';
import {
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';

import {
  APP_VERSION,
  CHANGELOG_STORAGE_KEY,
} from '../constants/version';

export const LATEST_CHANGELOG_VERSION = APP_VERSION;
export { CHANGELOG_STORAGE_KEY };

interface ChangelogEntry {
  id: string;
  title: string;
  description: string;
  icon: 'sparkles' | 'zap' | 'sync' | 'shield' | 'phone' | 'refresh';
  isNew?: boolean;
}

interface ChangelogRelease {
  version: string;
  label: string;
  date: string;
  entries: ChangelogEntry[];
}

const CHANGELOG_RELEASES: ChangelogRelease[] = [
  {
    version: '2.6.0',
    label: 'التحديث الحالي',
    date: 'أحدث التعديلات',
    entries: [
      {
        id: 'more-external-fallbacks-v260',
        title: 'مسارات تحميل بديلة أكثر لكل منصة',
        description:
          'إضافة مسارات خارجية مختبرة جديدة: Facebook للريلز العامة، وبدائل إضافية لـ Instagram وX وPinterest، ومسار صوت/فيديو بديل لـ YouTube، مع تجربة البدائل تلقائياً عند فشل المسار الأول.',
        icon: 'zap',
        isNew: true,
      },
    ],
  },
  {
    version: '2.5.1',
    label: 'إصدار سابق',
    date: 'أحدث التعديلات',
    entries: [
      {
        id: 'x-download-403-fix-v251',
        title: 'إصلاح تحميل فيديوهات X (خطأ 403)',
        description:
          'إرسال طلبات التحميل المباشر من غير Referer حتى لا يرفض مصدر فيديوهات X الطلب، فيعمل زر التحميل داخل الموقع مباشرة.',
        icon: 'zap',
        isNew: true,
      },
    ],
  },
  {
    version: '2.5.0',
    label: 'إصدار سابق',
    date: 'أحدث التعديلات',
    entries: [
      {
        id: 'external-providers-v250',
        title: 'مسارات تحميل خارجية جديدة',
        description:
          'إضافة مسارات خارجية مختبرة لـ X وPinterest بجودات مباشرة من مصدر الفيديو، ومسار تجريبي محدود الحصة لـ Instagram وYouTube، مع بقاء Facebook غير مدعوم سحابياً حالياً.',
        icon: 'zap',
        isNew: true,
      },
    ],
  },
  {
    version: '2.4.3',
    label: 'إصدار سابق',
    date: 'أحدث التعديلات',
    entries: [
      {
        id: 'tiktok-timeout-fix-v243',
        title: 'إصلاح مهلة استخراج مقاطع تيك توك الأبطأ',
        description:
          'رفع مهلة المسار الأساسي المنفرد لتيك توك حتى لا تُلغى المقاطع العامة الصالحة قبل عودة الروابط المباشرة، مع دعم قراءة نماذج GET القياسية.',
        icon: 'zap',
        isNew: true,
      },
      {
        id: 'honest-platform-status-v243',
        title: 'حماية الحصة وتحديث حالة دعم المنصات بصدق',
        description:
          'تقليل المحاولات للمنصات غير المدعومة سحابياً حالياً (YouTube وFacebook وInstagram وX وPinterest) وعرض تنبيه عربي صريح مع إبقاء اختصار الآيفون متاحاً.',
        icon: 'shield',
        isNew: true,
      },
    ],
  },
  {
    version: '2.4.2',
    label: 'إصدار سابق',
    date: 'تحديثات سابقة',
    entries: [
      {
        id: 'security-hardening-v242',
        title: 'تعزيز الأمان وحماية الروابط',
        description:
          'تشديد التحقق من نطاقات المنصات واشتراط روابط HTTPS فقط للوسائط والصور وترويسات حماية متقدمة مع فحص سلامة محرك المعالجة المحلي.',
        icon: 'shield',
        isNew: true,
      },
      {
        id: 'lean-cache-v242',
        title: 'تقليل حجم التحميل الأولي والكاش',
        description:
          'ضغط الحزمة الرئيسية وتقليص الكاش الأولي لهيكل التطبيق فقط مع تحميل التبويبات عند الحاجة وسقوف أمان لحجم الملفات داخل المتصفح.',
        icon: 'zap',
        isNew: true,
      },
    ],
  },
  {
    version: '2.4.1',
    label: 'تحديث سابق',
    date: 'تحسينات التوافق',
    entries: [
      {
        id: 'youtube-honest-notice',
        title: 'توضيح صريح حول روابط يوتيوب',
        description:
          'إيقاف المحاولات التلقائية غير المجدية لروابط يوتيوب وعرض تنبيه واضح مباشرة لتوفير الوقت والاتصال.',
        icon: 'shield',
      },
      {
        id: 'faster-initial-load',
        title: 'تحميل أسرع للتطبيق',
        description:
          'تقسيم الواجهة إلى حزم خفيفة تُحمَّل عند الحاجة فقط مع تقليل حجم الكاش الأولي وإظهار رقم الإصدار أسفل الشاشة.',
        icon: 'zap',
      },
    ],
  },
  {
    version: '2.4.0',
    label: 'تحديث سابق',
    date: 'استقرار الاستخراج',
    entries: [
      {
        id: 'tiktok-pipeline',
        title: 'تحسين استخراج روابط TikTok',
        description:
          'دعم فك الروابط المختصرة وتنظيف معاملات التتبع تلقائياً مع استخراج الفيديو والصوت بجودة أعلى وتمييز أوضح للمنشورات الخاصة أو غير المتاحة.',
        icon: 'sparkles',
      },
      {
        id: 'smart-failover',
        title: 'تبديل تلقائي ذكي وسرعة استجابة أعلى',
        description:
          'انتقال خفي وتلقائي بين المسارات البديلة مع سقف زمني ذكي وإيقاف مؤقت للمسارات المتعثرة لتسريع الفحص ومنع التعليق.',
        icon: 'zap',
      },
    ],
  },
  {
    version: '2.3.0',
    label: 'تحسينات سابقة',
    date: 'الأداء والمزامنة',
    entries: [
      {
        id: 'zero-reload-sync',
        title: 'تزامن لحظي فوري للسجل والتحميلات',
        description:
          'أي إضافة أو حذف أو تعديل يظهر مباشرة في الواجهة وعبر جميع التبويبات المفتوحة دون الحاجة لإعادة تحميل الصفحة.',
        icon: 'sync',
      },
      {
        id: 'local-processing',
        title: 'معالجة محلية وحفاظ أكبر على البيانات',
        description:
          'تشغيل التحميل المباشر ومعالجة الوسائط محلياً عبر متصفحك مع حفظ الملفات بأمان في جهازك للوصول إليها دون إنترنت.',
        icon: 'shield',
      },
      {
        id: 'ios-shortcuts',
        title: 'زر اختصار الآيفون (Shortcuts)',
        description:
          'إضافة زر مخصص لمستخدمي iPhone لتمرير الرابط مباشرة إلى اختصار الهاتف والتحميل عبر اتصال الجهاز مباشرة.',
        icon: 'phone',
      },
      {
        id: 'controlled-updates',
        title: 'تحكم آمن في تحديثات التطبيق',
        description:
          'إظهار زر «يوجد تحديث» فور توفر نسخة جديدة لتطبيقها بضغطة واحدة مع الحفاظ الكامل على سجل ملفاتك المحلية.',
        icon: 'refresh',
      },
    ],
  },
];

function renderEntryIcon(icon: ChangelogEntry['icon']) {
  const cls = 'w-4 h-4 shrink-0';
  switch (icon) {
    case 'sparkles':
      return <Sparkles className={`${cls} text-sky-300`} />;
    case 'zap':
      return <Zap className={`${cls} text-amber-300`} />;
    case 'sync':
      return <RefreshCw className={`${cls} text-emerald-300`} />;
    case 'shield':
      return <ShieldCheck className={`${cls} text-cyan-300`} />;
    case 'phone':
      return <Smartphone className={`${cls} text-indigo-300`} />;
    case 'refresh':
      return <CheckCircle2 className={`${cls} text-sky-300`} />;
  }
}

interface UpdatesModalProps {
  isOpen: boolean;
  onClose: () => void;
  hasUpdate: boolean;
  updating: boolean;
  onApplyUpdate: () => void;
}

export function UpdatesModal({
  isOpen,
  onClose,
  hasUpdate,
  updating,
  onApplyUpdate,
}: UpdatesModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/75 backdrop-blur-sm p-3 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="updates-modal-title"
    >
      <div
        dir="rtl"
        onClick={(e) => e.stopPropagation()}
        className="fluent-glass w-full max-w-lg max-h-[85vh] flex flex-col rounded-2xl border-sky-400/35 overflow-hidden text-right"
      >
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-sky-400/15 bg-[#060d1f]/60 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-sky-300" />
            </div>
            <div className="min-w-0">
              <h2
                id="updates-modal-title"
                className="text-base font-bold text-white leading-tight"
              >
                التعديلات الجديدة
              </h2>
              <p className="text-xs text-slate-400 font-mono-tech mt-0.5">
                الإصدار v{LATEST_CHANGELOG_VERSION}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق نافذة التعديلات"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-slate-400 hover:text-white hover:bg-slate-800/70 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {hasUpdate && (
            <div className="rounded-xl border border-amber-400/45 bg-amber-500/15 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs sm:text-sm text-amber-100 leading-relaxed">
                توجد نسخة أحدث جاهزة للتثبيت الآن دون التأثير على ملفاتك المحفوظة.
              </div>
              <button
                type="button"
                onClick={onApplyUpdate}
                disabled={updating}
                className="min-h-[44px] px-4 rounded-xl bg-amber-400 text-slate-950 hover:bg-amber-300 active:scale-[0.98] transition-all text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer shrink-0 disabled:opacity-65"
              >
                {updating ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : (
                  <RefreshCw className="w-4 h-4 shrink-0" />
                )}
                <span>{updating ? 'جاري التحديث...' : 'تطبيق التحديث الآن'}</span>
              </button>
            </div>
          )}

          {CHANGELOG_RELEASES.map((release) => (
            <section key={release.version} className="space-y-3">
              <div className="flex items-center justify-between gap-2 border-b border-sky-400/15 pb-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono-tech text-xs font-semibold text-sky-300">
                    v{release.version}
                  </span>
                  <span className="text-xs font-bold text-slate-100">
                    {release.label}
                  </span>
                </div>
                <span className="text-[11px] text-slate-400">{release.date}</span>
              </div>

              <ul className="space-y-2.5">
                {release.entries.map((entry) => (
                  <li
                    key={entry.id}
                    className="rounded-xl border border-sky-400/15 bg-slate-900/45 p-3.5 flex items-start gap-3"
                  >
                    <div className="w-8 h-8 rounded-lg bg-sky-500/10 border border-sky-400/20 flex items-center justify-center shrink-0 mt-0.5">
                      {renderEntryIcon(entry.icon)}
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-bold text-white leading-snug">
                          {entry.title}
                        </h3>
                        {entry.isNew && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-sky-500/20 border border-sky-400/35 text-sky-200">
                            جديد
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        {entry.description}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <div className="px-5 py-3.5 border-t border-sky-400/15 bg-[#060d1f]/60 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="w-full min-h-[44px] rounded-xl bg-sky-500 text-slate-950 text-sm font-bold hover:bg-sky-400 active:scale-[0.99] transition-all cursor-pointer"
          >
            حسناً، فهمت
          </button>
        </div>
      </div>
    </div>
  );
}
