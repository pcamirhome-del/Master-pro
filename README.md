# ميديا سيف برو (MediaSafe Pro)

تطبيق ويب تقدمي (PWA) متكامل يعمل مباشرة على متصفح الآيفون (Safari و Google Chrome) وسطح المكتب بدون أي إعدادات محلية أو طرفية أو واجهات مدفوعة، للنشر الفوري على **Vercel** أو التشغيل عبر Node.js.

---

## المعمارية السحابية الذاتية (Zero-Setup Full-Stack)

- **الواجهة الأمامية (React 19 + TypeScript + Tailwind CSS + Vite PWA)**:
  - تعمل بواجهة عربية كاملة (`dir="rtl"`) متجاوبة مع شاشات الهواتف والآيفون (`viewport-fit=cover`، وحقول بخط `16px` لمنع التكبير التلقائي).
  - تخزن الملفات المحملة وأجزاء التحميل في `IndexedDB` للعمل أوفلاين عند تصفح وتشغيل المكتبة.
  - تعالج قص المقاطع بالثانية الدقيقة واستخراج الصوت على جهاز المستخدم عبر `ffmpeg.wasm` مع بديل `WebAudio / Byte-Range` دون استهلاك وقت تنفيذ الدوال الخادمية.
- **نقاط النهاية الخادمية (`/api/` — Vercel Serverless Functions & Express)**:
  - `POST /api/extract`: استخراج سريع (`< 3s`) للروابط المباشرة والجودات الحقيقية من يوتيوب (`@distube/ytdl-core`) وتيك توك وإكس وفيسبوك وإنستجرام والروابط المباشرة.
  - `GET /api/download`: تمرير البث المباشر مع ترويسات `Content-Disposition` و`Content-Length` و`HTTP Range (206 Partial Content)` لدعم الإيقاف المؤقت والاستكمال وتجاوز قيود CORS.
  - `GET /api/browse`: متصفح مدمج خفيف يحقن زر **"تحميل ⬇️"** مع قائمة الجودات الحقيقية بجانب كل فيديو وصورة.

---

## التشغيل والنشر

### التشغيل المحلي (تطوير)
```bash
npm install
npm run dev
```

### البناء والتشغيل للإنتاج
```bash
npm run build
npm start
```

### النشر على Vercel
ارفع المستودع إلى GitHub واربطه مباشرة بـ **Vercel** — ملف `vercel.json` مهيأ مسبقاً لتوجيه `/api/*` إلى Vercel Functions وتفعيل PWA Service Worker.

---

Developed by Amir Lamay | Offline Media Engine
