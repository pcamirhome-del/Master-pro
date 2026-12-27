import express, { type Request, type Response } from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import extractHandler from './api/extract.ts';
import downloadHandler from './api/download.ts';
import scanHandler from './api/scan.ts';

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  const adapt =
    (
      handler: (
        req: VercelRequest,
        res: VercelResponse
      ) => Promise<unknown> | unknown
    ) =>
    async (req: Request, res: Response) => {
      try {
        await handler(
          req as unknown as VercelRequest,
          res as unknown as VercelResponse
        );
      } catch (err) {
        if (!res.headersSent) {
          res.status(500).json({
            error:
              err instanceof Error
                ? err.message
                : 'حدث خطأ داخلي غير متوقع في الخادم.',
          });
        }
      }
    };

  app.all('/api/extract', adapt(extractHandler));
  app.all('/api/download', adapt(downloadHandler));
  app.all('/api/scan', adapt(scanHandler));

  if (!isProd) {
    // Clean up any stale dev-sw.js registered in browser preview so Vite's
    // React Refresh preamble in index.html is always fetched fresh.
    app.get('/dev-sw.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.send(`
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) {
      client.navigate(client.url);
    }
  })());
});
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`MediaSafe Pro server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
