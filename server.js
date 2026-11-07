import express from 'express';
import path from 'node:path';
import { config } from './src/config.js';
import './src/db.js';
import { cookieParser, loadSession, csrfProtect, cleanupSessions } from './src/auth.js';
import { cleanupTmpDir } from './src/files.js';
import { viewHelpers } from './src/util.js';
import { icon } from './src/icons.js';
import { ACTION_LABELS } from './src/audit.js';
import { router as authRouter, initSetupCode, needsSetup } from './src/routes/auth.js';
import { router as adminRouter } from './src/routes/admin.js';
import { router as uploadsRouter } from './src/routes/uploads.js';
import { router as submissionsRouter } from './src/routes/submissions.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', path.join(config.root, 'views'));
  Object.assign(app.locals, viewHelpers, { icon, ACTION_LABELS, appName: config.appName, user: null, flash: [], csrf: '', path: '' });

  // ترويسات أمان عامة
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        "frame-src 'self'",
        "object-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'self'",
      ].join('; '),
    });
    if (config.secureCookies) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  app.use('/static', express.static(path.join(config.root, 'public'), { maxAge: '1h' }));
  app.get('/favicon.ico', (_req, res) => res.redirect('/static/favicon.svg'));

  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(cookieParser);
  app.use(loadSession);
  app.use((req, res, next) => {
    res.locals.path = req.path;
    if (needsSetup() && !['/setup'].includes(req.path)) return res.redirect('/setup');
    next();
  });
  app.use(csrfProtect);

  app.use(authRouter);
  app.use(adminRouter);
  app.use(submissionsRouter);
  app.use(uploadsRouter);

  app.use((req, res) => {
    res.status(404).render('error', { title: 'الصفحة غير موجودة', message: 'الرابط الذي طلبته غير موجود.' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    console.error(err);
    if (res.headersSent) return res.destroy();
    res.status(500).render('error', { title: 'خطأ في الخادم', message: 'حدث خطأ غير متوقع. حاول مرة أخرى، وإذا تكرر أبلغ المشرف.' });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.js')) {
  initSetupCode();
  cleanupSessions();
  cleanupTmpDir();
  setInterval(() => { cleanupSessions(); cleanupTmpDir(); }, 3600_000).unref();
  createApp().listen(config.port, config.host, () => {
    console.log(`${config.appName} يعمل على http://localhost:${config.port}`);
  });
}
