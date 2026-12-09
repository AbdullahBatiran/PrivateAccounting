import express from 'express';
import path from 'node:path';
import { config } from './src/config.js';
import './src/db.js';
import { cookieParser, loadSession, csrfProtect, cleanupSessions, flash } from './src/auth.js';
import { cleanupTmpDir } from './src/files.js';
import { viewHelpers } from './src/util.js';
import { icon } from './src/icons.js';
import { ACTION_LABELS } from './src/audit.js';
import { router as authRouter, initSetupCode, needsSetup } from './src/routes/auth.js';
import { router as adminRouter } from './src/routes/admin.js';
import { router as uploadsRouter } from './src/routes/uploads.js';
import { router as submissionsRouter } from './src/routes/submissions.js';
import { router as inventoryRouter } from './src/routes/inventory.js';
import { router as reportRouter } from './src/routes/report.js';
import { router as qoyodRouter, syncNow as qoyodSync } from './src/routes/qoyod.js';
import { router as casesRouter } from './src/routes/cases.js';
import { router as invoicesRouter } from './src/routes/invoices.js';
import { router as budgetRouter } from './src/routes/budget.js';
import { router as localContentRouter } from './src/routes/localContent.js';
import { router as incomeRouter } from './src/routes/income.js';
import { router as assetsRouter } from './src/routes/assets.js';
import { router as statementsRouter } from './src/routes/statements.js';
import { router as membershipRouter } from './src/routes/membership.js';
import { router as paymentOrdersRouter } from './src/routes/paymentOrders.js';
import { userNotices } from './src/notices.js';
import { resumeQueue as resumeInvoiceReads } from './src/invoices.js';
import { fmtQty } from './src/inventory.js';
import { scheduleBackups } from './src/backup.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', path.join(config.root, 'views'));
  // حفظ القوالب المترجمة في الذاكرة (بدونه يُعاد تحليل كل قالب وكل include في كل طلب)
  app.set('view cache', process.env.NODE_ENV !== 'development');
  Object.assign(app.locals, viewHelpers, { icon, ACTION_LABELS, fmtQty, appName: config.appName, banner: config.banner, assetV: Date.now().toString(36), user: null, flash: [], csrf: '', path: '' });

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
  app.get('/favicon.ico', (_req, res) => res.redirect('/static/favicon.png'));

  // بيان التطبيق: يسمح بتثبيت الموقع كتطبيق مستقل من Chrome/Edge وعلى الجوال
  app.get('/manifest.webmanifest', (_req, res) => {
    res.type('application/manifest+json').set('Cache-Control', 'public, max-age=3600').send(JSON.stringify({
      id: '/',
      name: config.appName,
      short_name: config.appName,
      description: 'رفع ومتابعة الملفات المحاسبية للفروع',
      lang: 'ar',
      dir: 'rtl',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#f5f5ef',
      theme_color: '#4f5d16',
      icons: [
        { src: '/static/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/static/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/static/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/static/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }));
  });

  // parameterLimit مرتفع لأن نموذج جرد المخزون يرسل 8 حقول لكل صنف (حتى 400 صنف)
  app.use(express.urlencoded({ extended: false, limit: '2mb', parameterLimit: 5000 }));
  app.use(cookieParser);
  app.use(loadSession);
  app.use((req, res, next) => {
    res.locals.path = req.path;
    if (needsSetup() && !['/setup'].includes(req.path)) return res.redirect('/setup');
    // إشعارات الموظفة أعلى الصفحات (تجاوز حد العهدة، وتذكير الجرد آخر الشهر)
    res.locals.notices = req.user && req.method === 'GET' && !/^\/(files|public)\/|\/(excel|download)$/.test(req.path) ? userNotices(req.user) : [];
    next();
  });
  app.use(csrfProtect);

  app.use(authRouter);
  app.use(adminRouter);
  app.use(inventoryRouter);
  app.use(reportRouter);
  app.use(qoyodRouter);
  app.use(casesRouter);
  app.use(invoicesRouter);
  app.use(budgetRouter);
  app.use(localContentRouter);
  app.use(incomeRouter);
  app.use(assetsRouter);
  app.use(statementsRouter);
  app.use(membershipRouter);
  app.use(paymentOrdersRouter);
  app.use(submissionsRouter);
  app.use(uploadsRouter);

  app.use((req, res) => {
    res.status(404).render('error', { title: 'الصفحة غير موجودة', message: 'الرابط الذي طلبته غير موجود.' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    console.error(err);
    if (res.headersSent) return res.destroy();
    // ملف على الجهاز مفتوح في Excel (أو برنامج آخر) فلا يمكن استبداله
    if (['EBUSY', 'EPERM'].includes(err?.code) && err.path) {
      const message = `الملف «${path.basename(String(err.path))}» مفتوح في Excel أو برنامج آخر على الجهاز، فلم يُستبدل. أغلقيه ثم أعيدي المحاولة.`;
      const ref = req.get('referer');
      let back = null;
      try { const u = new URL(ref); if (u.host === req.get('host')) back = u.pathname + u.search; } catch { /* بلا رابط رجوع */ }
      if (back && req.session) { flash(req, 'error', message); return res.redirect(back); }
      return res.status(409).render('error', { title: 'الملف مفتوح', message });
    }
    res.status(500).render('error', { title: 'خطأ في الخادم', message: 'حدث خطأ غير متوقع. حاول مرة أخرى، وإذا تكرر أبلغ المشرف.' });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.js')) {
  initSetupCode();
  cleanupSessions();
  cleanupTmpDir();
  setInterval(() => { cleanupSessions(); cleanupTmpDir(); }, 3600_000).unref();
  resumeInvoiceReads(); // قراءة الفواتير التي انقطعت عند إيقاف الخادم
  scheduleBackups(); // نسخة احتياطية تلقائية كل يوم
  // القيود المحذوفة من برنامج قيود: تُلغى من التقرير المالي (كل دقيقتين)
  setInterval(() => { qoyodSync().catch(() => {}); }, 2 * 60 * 1000).unref();
  setTimeout(() => { qoyodSync().catch(() => {}); }, 15_000).unref();
  createApp().listen(config.port, config.host, () => {
    console.log(`${config.appName} يعمل على http://localhost:${config.port}`);
  });
}
