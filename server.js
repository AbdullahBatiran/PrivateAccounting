import express from 'express';
import path from 'node:path';
import { config } from './src/config.js';
import './src/db.js';
import { cookieParser, loadSession, csrfProtect, cleanupSessions, flash } from './src/auth.js';
import { cleanupTmpDir, uploadGuard } from './src/files.js';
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
import { router as depreciationRouter } from './src/routes/depreciation.js';
import { router as statementsRouter } from './src/routes/statements.js';
import { router as membershipRouter } from './src/routes/membership.js';
import { router as paymentOrdersRouter } from './src/routes/paymentOrders.js';
import { router as projectRevenueRouter } from './src/routes/projectRevenue.js';
import { userNotices } from './src/notices.js';
import { resumeQueue as resumeInvoiceReads } from './src/invoices.js';
import { fmtQty } from './src/inventory.js';
import { scheduleBackups } from './src/backup.js';
import { errorReport } from './src/errorInfo.js';
import { secureDataFiles } from './src/hardening.js';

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
        "style-src 'self'",
        "font-src 'self'",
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

  // الخط محفوظ داخل النظام: لا تنتظر الصفحات الإنترنت (ملفاته لا تتغيّر فتُحفظ في المتصفح سنة)
  app.use('/static/fonts', express.static(path.join(config.root, 'public', 'fonts'), { setHeaders: (res, f) => { if (f.endsWith('.woff2')) res.set('Cache-Control', 'public, max-age=31536000, immutable'); } }));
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
  app.use(uploadGuard);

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
  app.use(depreciationRouter);
  app.use(statementsRouter);
  app.use(membershipRouter);
  app.use(paymentOrdersRouter);
  app.use(projectRevenueRouter);
  app.use(submissionsRouter);
  app.use(uploadsRouter);

  app.use((req, res) => {
    res.status(404).render('error', { title: 'الصفحة غير موجودة', message: 'الرابط الذي طلبته غير موجود.' });
  });

  // كل خطأ يُشرح بالضبط: ما المشكلة، وكيف تُحل، وأين حدثت، مع رمز يُبحث به في سجل الخادم
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const info = errorReport(err, req);
    console.error(`[خطأ ${info.ref}] ${req.method} ${req.originalUrl} — ${req.user?.username || 'زائر'} — ${info.title}`, err);
    if (res.headersSent) return res.destroy();
    // مشكلة من خارج البرنامج (ملف مفتوح، إنترنت…) أثناء حفظ أو رفع: نرجع لنفس الصفحة ومعها الشرح
    if (info.userFixable && req.method !== 'GET' && req.session) {
      let back = null;
      try { const u = new URL(req.get('referer')); if (u.host === req.get('host')) back = u.pathname + u.search; } catch { /* بلا رابط رجوع */ }
      if (back) { flash(req, 'error', `${info.problem} ${info.fix} (رمز الخطأ ${info.ref})`); return res.redirect(back); }
    }
    const admin = !!req.user?.isAdmin;
    res.status(info.userFixable ? 409 : 500).render('error', {
      title: info.title, message: info.problem,
      info: { ...info, tech: admin ? info.tech : '', where: admin ? info.where : '', at: new Date() },
    });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.js')) {
  for (const w of secureDataFiles()) console.warn(`[تحذير أمني] ${w}`);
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
