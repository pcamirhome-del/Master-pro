export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return 'الحجم غير محدد';
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '0.0 MB/s';
  }
  const mbps = bytesPerSec / (1024 * 1024);
  if (mbps >= 0.1) {
    return `${mbps.toFixed(2)} MB/s`;
  }
  const kbps = bytesPerSec / 1024;
  return `${Math.round(kbps)} KB/s`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) {
    return '00:00';
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function sanitizeFilename(name: string, ext: string): string {
  const safeInput = typeof name === 'string' ? name : '';
  const cleaned = safeInput
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '')
    .replace(/\.\.+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, '_')
    .slice(0, 72)
    .trim();
  const safeExt = (typeof ext === 'string' ? ext : '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase()
    .slice(0, 8) || 'mp4';
  const base = cleaned || `mediasafe_${Date.now()}`;
  return `${base}.${safeExt}`;
}

export function formatArabicDate(timestamp: number): string {
  try {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
    return new Intl.DateTimeFormat('ar-EG', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

export function isValidHttpUrl(value: string): boolean {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    return false;
  }
  try {
    const u = new URL(value.trim());
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

export function isSafeHttpsUrl(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    return false;
  }
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function isSafeYouTubeEmbedUrl(value: string | null | undefined): boolean {
  if (!isSafeHttpsUrl(value)) return false;
  return /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/[a-zA-Z0-9_-]{11}(?:[?#]|$)/i.test(
    String(value).trim()
  );
}
