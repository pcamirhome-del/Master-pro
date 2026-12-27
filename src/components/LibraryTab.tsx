import React, { useEffect, useMemo, useState } from 'react';
import {
  FolderDown,
  Trash2,
  Film,
  Music,
  Image as ImageIcon,
} from 'lucide-react';
import {
  formatArabicDate,
  formatBytes,
  formatDuration,
  isSafeHttpsUrl,
  sanitizeFilename,
} from '../utils/formatters';
import type { LibraryItem } from '../types/media';
import {
  MessengerIcon,
  TelegramIcon,
  WhatsAppIcon,
} from './PlatformIcons';

type LibraryFilter = 'all' | 'video' | 'audio';

interface LibraryTabProps {
  items: LibraryItem[];
  onDeleteItem: (id: string) => void;
  onNotify: (msg: string) => void;
}

interface MediaCardProps {
  item: LibraryItem;
  onDelete: (id: string) => void;
  onNotify: (msg: string) => void;
}

const MediaLibraryCard: React.FC<MediaCardProps> = ({
  item,
  onDelete,
  onNotify,
}) => {
  const [objectUrl, setObjectUrl] = useState<string>('');

  useEffect(() => {
    if (!(item.blob instanceof Blob)) {
      setObjectUrl('');
      return;
    }
    const url = URL.createObjectURL(item.blob);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [item.blob]);

  const filename = sanitizeFilename(item.title, item.ext);

  const triggerBlobDownload = () => {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    onNotify(`تم بدء حفظ "${filename}" في التنزيلات.`);
  };

  // Check navigator.canShare({ files: [mediaFile] }) FIRST so iOS Safari / Chrome opens the native Share Sheet with "Save Video"
  const handleSaveToStudio = async () => {
    const mediaFile = new File([item.blob], filename, { type: item.mimeType });
    const nav = navigator as Navigator & {
      canShare?: (data: ShareData) => boolean;
    };

    if (
      typeof nav.share === 'function' &&
      typeof nav.canShare === 'function' &&
      nav.canShare({ files: [mediaFile] })
    ) {
      try {
        await nav.share({
          files: [mediaFile],
          title: item.title,
        });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
      }
    }

    try {
      const win = window as unknown as {
        showSaveFilePicker?: (opts: unknown) => Promise<{
          createWritable: () => Promise<{
            write: (data: Blob) => Promise<void>;
            close: () => Promise<void>;
          }>;
        }>;
      };

      if (typeof win.showSaveFilePicker === 'function') {
        const handle = await win.showSaveFilePicker({
          suggestedName: filename,
          types: [
            {
              description: 'Media File',
              accept: { [item.mimeType]: [`.${item.ext}`] },
            },
          ],
        });
        const writable = await handle.createWritable();
        await writable.write(item.blob);
        await writable.close();
        onNotify(`تم حفظ "${filename}" في جهازك بنجاح.`);
        return;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
    }

    triggerBlobDownload();
  };

  const handleDirectShare = async (
    target: 'whatsapp' | 'messenger' | 'telegram'
  ) => {
    const file = new File([item.blob], filename, { type: item.mimeType });
    const nav = navigator as Navigator & {
      canShare?: (data: ShareData) => boolean;
    };

    if (
      typeof nav.share === 'function' &&
      typeof nav.canShare === 'function' &&
      nav.canShare({ files: [file] })
    ) {
      try {
        await nav.share({
          files: [file],
          title: item.title,
        });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
      }
    }

    triggerBlobDownload();
    const label =
      target === 'whatsapp'
        ? 'واتساب'
        : target === 'telegram'
        ? 'تليجرام'
        : 'ماسنجر';
    const text = encodeURIComponent(item.title);
    const safeSource = isSafeHttpsUrl(item.sourceUrl) ? item.sourceUrl : '';
    const deepLink =
      target === 'whatsapp'
        ? `whatsapp://send?text=${text}`
        : target === 'telegram'
        ? safeSource
          ? `tg://msg_url?url=${encodeURIComponent(safeSource)}&text=${text}`
          : `tg://msg?text=${text}`
        : safeSource
        ? `fb-messenger://share/?link=${encodeURIComponent(safeSource)}`
        : '';

    onNotify(`تم حفظ الملف لإرفاقه مباشرة داخل ${label}.`);
    if (deepLink) {
      window.location.href = deepLink;
    }
  };

  return (
    <article className="fluent-glass fluent-glass-interactive rounded-2xl overflow-hidden flex flex-col">
      <div className="bg-[#040916] border-b border-sky-400/15">
        {item.mediaType === 'video' && objectUrl && (
          <video
            src={objectUrl}
            controls
            playsInline
            preload="metadata"
            className="w-full aspect-video max-h-64 bg-black"
          />
        )}
        {item.mediaType === 'audio' && objectUrl && (
          <div className="p-4 space-y-3">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-xl bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
                <Music className="w-5 h-5 text-emerald-400" />
              </div>
              <div className="min-w-0">
                <div className="text-xs text-emerald-300 font-semibold">
                  ملف صوتي محلي ({item.ext.toUpperCase()})
                </div>
                <div className="text-xs text-slate-400 font-mono-tech">
                  {formatBytes(item.sizeBytes)}
                </div>
              </div>
            </div>
            <audio src={objectUrl} controls className="w-full" />
          </div>
        )}
        {item.mediaType === 'image' && objectUrl && (
          <img
            src={objectUrl}
            alt={item.title}
            className="w-full max-h-64 object-contain bg-slate-950"
          />
        )}
      </div>

      <div className="p-4 space-y-3.5 flex-1 flex flex-col justify-between">
        <div className="space-y-1.5">
          <h3 className="text-sm sm:text-base font-bold text-white leading-snug line-clamp-2">
            {item.title}
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
            <span className="inline-flex items-center gap-1 text-sky-300 font-medium">
              {item.mediaType === 'video' ? (
                <Film className="w-3.5 h-3.5" />
              ) : item.mediaType === 'audio' ? (
                <Music className="w-3.5 h-3.5" />
              ) : (
                <ImageIcon className="w-3.5 h-3.5" />
              )}
              <span>{item.qualityLabel}</span>
            </span>
            {item.duration > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono-tech">
                  {formatDuration(item.duration)}
                </span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono-tech">{formatBytes(item.sizeBytes)}</span>
            <span aria-hidden="true">·</span>
            <span className="text-slate-400">
              {formatArabicDate(item.createdAt)}
            </span>
          </div>
        </div>

        <div className="space-y-2 pt-1">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={handleSaveToStudio}
              className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl bg-sky-500 px-3 text-xs font-bold text-slate-950 hover:bg-sky-400 active:scale-[0.98] transition-all cursor-pointer"
            >
              <FolderDown className="w-4 h-4 shrink-0" />
              <span>حفظ في الاستوديو</span>
            </button>
            <button
              type="button"
              onClick={() => onDelete(item.id)}
              className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/10 px-3 text-xs font-semibold text-rose-200 hover:bg-rose-500/20 cursor-pointer"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              <span>حذف</span>
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={() => handleDirectShare('whatsapp')}
              className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-2 text-[11px] sm:text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 cursor-pointer break-words leading-tight"
            >
              <WhatsAppIcon className="w-4 h-4 shrink-0" />
              <span>واتساب</span>
            </button>
            <button
              type="button"
              onClick={() => handleDirectShare('messenger')}
              className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl border border-blue-400/30 bg-blue-500/15 px-2 text-[11px] sm:text-xs font-semibold text-blue-200 hover:bg-blue-500/25 cursor-pointer break-words leading-tight"
            >
              <MessengerIcon className="w-4 h-4 shrink-0" />
              <span>ماسنجر</span>
            </button>
            <button
              type="button"
              onClick={() => handleDirectShare('telegram')}
              className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-xl border border-sky-400/30 bg-sky-500/15 px-2 text-[11px] sm:text-xs font-semibold text-sky-200 hover:bg-sky-500/25 cursor-pointer break-words leading-tight"
            >
              <TelegramIcon className="w-4 h-4 shrink-0" />
              <span>تليجرام</span>
            </button>
          </div>
        </div>
      </div>
    </article>
  );
};

export const LibraryTab: React.FC<LibraryTabProps> = ({
  items,
  onDeleteItem,
  onNotify,
}) => {
  const [filter, setFilter] = useState<LibraryFilter>('all');

  const filteredItems = useMemo(() => {
    if (filter === 'all') return items;
    if (filter === 'video') {
      return items.filter(
        (i) => i.mediaType === 'video' || i.mediaType === 'image'
      );
    }
    return items.filter((i) => i.mediaType === 'audio');
  }, [items, filter]);

  const totalStorage = useMemo(
    () => items.reduce((acc, i) => acc + i.sizeBytes, 0),
    [items]
  );

  return (
    <div className="space-y-4">
      <div className="fluent-glass rounded-2xl p-2">
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => setFilter('all')}
            className={`min-h-[44px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
              filter === 'all'
                ? 'bg-sky-500 text-slate-950'
                : 'text-slate-300 hover:bg-slate-800/60'
            }`}
          >
            الكل ({items.length})
          </button>
          <button
            type="button"
            onClick={() => setFilter('video')}
            className={`min-h-[44px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
              filter === 'video'
                ? 'bg-sky-500 text-slate-950'
                : 'text-slate-300 hover:bg-slate-800/60'
            }`}
          >
            فيديوهات (
            {
              items.filter(
                (i) => i.mediaType === 'video' || i.mediaType === 'image'
              ).length
            }
            )
          </button>
          <button
            type="button"
            onClick={() => setFilter('audio')}
            className={`min-h-[44px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
              filter === 'audio'
                ? 'bg-sky-500 text-slate-950'
                : 'text-slate-300 hover:bg-slate-800/60'
            }`}
          >
            صوتيات ({items.filter((i) => i.mediaType === 'audio').length})
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between px-1 text-xs text-slate-300">
        <span>المكتبة المحفوظة على الجهاز (IndexedDB)</span>
        <span className="font-mono-tech text-sky-300">
          {formatBytes(totalStorage)}
        </span>
      </div>

      {filteredItems.length === 0 ? (
        <div className="fluent-glass rounded-2xl p-8 text-center space-y-2">
          <p className="text-sm font-semibold text-slate-200">
            لا توجد ملفات محفوظة في هذا القسم بعد
          </p>
          <p className="text-xs text-slate-400">
            كل الملفات التي تحملها أو تقصها ستُحفظ هنا لتشغيلها وحفظها في
            الاستوديو ومشاركتها حتى بدون إنترنت.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredItems.map((item) => (
            <MediaLibraryCard
              key={item.id}
              item={item}
              onDelete={onDeleteItem}
              onNotify={onNotify}
            />
          ))}
        </div>
      )}
    </div>
  );
};
