import { Router } from 'express';
import crypto from 'node:crypto';
import { q, tx } from '../db.js';
import {
  hashPassword, verifyPassword, verifyAgainstDummy, passwordProblem, createSession, destroySession,
  destroyUserSessions, requireLogin, flash, loginBlocked, loginFailed, loginSucceeded,
} from '../auth.js';
import { audit } from '../audit.js';
import { str } from '../util.js';

export const router = Router();

// ---------- الإعداد الأول (إنشاء أول مشرف) ----------
// يُطبع رمز الإعداد في سجل الخادم عند التشغيل لمنع أي شخص آخر من الاستيلاء على النظام.
// حماية إضافية: الرمز طويل (12 حرفاً) وصالح ساعة واحدة، وبعد 5 محاولات خاطئة يُلغى ويلزم إعادة تشغيل الخادم،
// والصفحة لا تُفتح إلا من نفس جهاز الخادم ما لم يُضبط SETUP_ALLOW_REMOTE=1 (مؤقتاً عند التثبيت على خادم بعيد).
export let setupCode = null;
let setupExpires = 0;
let setupFails = 0;
const SETUP_TTL_MS = 60 * 60_000;
const SETUP_MAX_FAILS = 5;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // بلا أحرف متشابهة (O/0، I/1)
export function needsSetup() {
  return q.get(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`).n === 0;
}
export function initSetupCode() {
  if (needsSetup()) {
    const raw = Array.from({ length: 12 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
    setupCode = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
    setupExpires = Date.now() + SETUP_TTL_MS;
    setupFails = 0;
    console.log('\n==================================================');
    console.log(' لا يوجد مشرف بعد. افتح /setup في المتصفح (من نفس جهاز الخادم)');
    console.log(` رمز الإعداد: ${setupCode}  (صالح ساعة واحدة)`);
    console.log('==================================================\n');
  }
}
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress) && (!req.app.get('trust proxy') || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip));
/** سبب منع صفحة الإعداد، أو null */
function setupBlocked(req) {
  if (process.env.SETUP_ALLOW_REMOTE !== '1' && !isLocal(req)) return 'الإعداد الأولي متاح من جهاز الخادم نفسه فقط (http://localhost). للتثبيت على خادم بعيد شغّل الخادم مؤقتاً مع SETUP_ALLOW_REMOTE=1 ثم احذفه.';
  if (!setupCode || Date.now() > setupExpires) return 'انتهت صلاحية رمز الإعداد أو أُلغي بعد محاولات خاطئة. أعد تشغيل الخادم للحصول على رمز جديد.';
  return null;
}
const sameCode = (a, b) => {
  const x = Buffer.from(String(a).toUpperCase().replace(/[\s-]/g, '')); const y = Buffer.from(String(b).replace(/-/g, ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

router.get('/setup', (req, res) => {
  if (!needsSetup()) return res.redirect('/login');
  const blocked = setupBlocked(req);
  res.status(blocked ? 403 : 200).render('setup', { title: 'الإعداد الأولي', error: blocked, form: {} });
});

router.post('/setup', (req, res) => {
  if (!needsSetup()) return res.redirect('/login');
  const form = { username: str(req.body.username, 50), full_name: str(req.body.full_name, 100) };
  const blocked = setupBlocked(req);
  if (blocked) return res.status(403).render('setup', { title: 'الإعداد الأولي', error: blocked, form });
  const code = str(req.body.code, 30);
  const password = String(req.body.password || '');
  let error = null;
  if (!sameCode(code, setupCode)) {
    setupFails += 1;
    console.warn(`[الإعداد الأولي] رمز خاطئ من ${req.ip} (${setupFails}/${SETUP_MAX_FAILS})`);
    if (setupFails >= SETUP_MAX_FAILS) { setupCode = null; console.warn('[الإعداد الأولي] أُلغي الرمز بعد محاولات خاطئة. أعد تشغيل الخادم.'); }
    error = setupCode ? 'رمز الإعداد غير صحيح. تجده في نافذة تشغيل الخادم.' : 'أُلغي رمز الإعداد بعد محاولات خاطئة كثيرة. أعد تشغيل الخادم للحصول على رمز جديد.';
  }
  else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(form.username)) error = 'اسم المستخدم: 3 أحرف على الأقل، بالإنجليزية والأرقام فقط';
  else if (!form.full_name) error = 'الاسم الكامل مطلوب';
  else error = passwordProblem(password) || (password !== req.body.password2 ? 'كلمتا المرور غير متطابقتين' : null);
  if (error) return res.status(400).render('setup', { title: 'الإعداد الأولي', error, form });

  const user = tx(() => {
    const r = q.run(
      `INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?, 'admin')`,
      form.username, form.full_name, hashPassword(password),
    );
    const u = { id: Number(r.lastInsertRowid), username: form.username, full_name: form.full_name };
    audit(req, { user: u, action: 'setup', entityType: 'user', entityId: u.id, summary: `إنشاء حساب المشرف الأول: ${u.full_name}` });
    return u;
  });
  setupCode = null;
  createSession(res, req, user.id);
  res.redirect('/admin/settings');
});

// ---------- الدخول ----------
router.get('/login', (req, res) => {
  if (needsSetup()) return res.redirect('/setup');
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'تسجيل الدخول', error: null, username: '', next: str(req.query.next, 300) });
});

router.post('/login', (req, res) => {
  const username = str(req.body.username, 50);
  const password = String(req.body.password || '');
  const next = str(req.body.next, 300);
  const key = `${req.ip}|${username.toLowerCase()}`;
  const fail = (error, status = 401) =>
    res.status(status).render('login', { title: 'تسجيل الدخول', error, username, next });

  if (loginBlocked(key)) return fail('محاولات كثيرة خاطئة. حاول بعد 10 دقائق.', 429);

  const user = q.get('SELECT * FROM users WHERE username = ?', username);
  const ok = user ? verifyPassword(password, user.password_hash) : verifyAgainstDummy(password);
  if (!ok || !user.is_active) {
    loginFailed(key);
    audit(req, {
      user: null, username, action: 'login_failed', entityType: 'user', entityId: user?.id,
      summary: `محاولة دخول فاشلة باسم المستخدم "${username}"${user && !user.is_active ? ' (حساب موقوف)' : ''}`,
    });
    return fail(user && !user.is_active && ok ? 'هذا الحساب موقوف. تواصل مع المشرف.' : 'اسم المستخدم أو كلمة المرور غير صحيحة');
  }
  loginSucceeded(key);
  q.run('UPDATE users SET last_login_at = ? WHERE id = ?', new Date().toISOString(), user.id);
  createSession(res, req, user.id);
  audit(req, { user, action: 'login', entityType: 'user', entityId: user.id, summary: `تسجيل دخول ${user.full_name}` });
  // السماح فقط بالتحويل لمسارات داخلية
  const safeNext = next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
  res.redirect(safeNext);
});

router.post('/logout', (req, res) => {
  if (req.user) audit(req, { action: 'logout', entityType: 'user', entityId: req.user.id, summary: `تسجيل خروج ${req.user.full_name}` });
  destroySession(req, res);
  res.redirect('/login');
});

// ---------- تغيير كلمة المرور ----------
router.get('/account/password', requireLogin, (req, res) => {
  res.render('change-password', { title: 'تغيير كلمة المرور', error: null });
});

router.post('/account/password', requireLogin, (req, res) => {
  const current = String(req.body.current || '');
  const pw = String(req.body.password || '');
  const row = q.get('SELECT password_hash FROM users WHERE id = ?', req.user.id);
  let error = null;
  if (!verifyPassword(current, row.password_hash)) error = 'كلمة المرور الحالية غير صحيحة';
  else if (current === pw) error = 'اختر كلمة مرور مختلفة عن الحالية';
  else error = passwordProblem(pw) || (pw !== req.body.password2 ? 'كلمتا المرور غير متطابقتين' : null);
  if (error) return res.status(400).render('change-password', { title: 'تغيير كلمة المرور', error });

  q.run('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?', hashPassword(pw), req.user.id);
  destroyUserSessions(req.user.id, req.session.tokenHash);
  audit(req, { action: 'password_change', entityType: 'user', entityId: req.user.id, summary: `${req.user.full_name} غيّر كلمة المرور الخاصة به` });
  flash(req, 'success', 'تم تغيير كلمة المرور بنجاح');
  res.redirect('/');
});
