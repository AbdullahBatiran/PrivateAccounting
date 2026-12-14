import crypto from 'node:crypto';
import { q } from './db.js';
import { config } from './config.js';

// اسم كوكي الجلسة قابل للتغيير حتى تعمل نسختان على نفس الجهاز (مثل النسخة التجريبية) دون أن تتداخل جلساتهما
export const SESSION_COOKIE = process.env.SESSION_COOKIE || 'sid';

// ---------- كلمات المرور (scrypt المدمجة في Node) ----------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltB64, hashB64] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(N), r: Number(r), p: Number(p),
    });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// تأخير ثابت عند عدم وجود المستخدم لتجنّب كشف أسماء المستخدمين عبر التوقيت
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));
export function verifyAgainstDummy(password) {
  verifyPassword(password, DUMMY_HASH);
  return false;
}

export function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'كلمة المرور يجب أن تكون 8 أحرف على الأقل';
  if (pw.length > 200) return 'كلمة المرور طويلة جداً';
  return null;
}

// ---------- الجلسات ----------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function createSession(res, req, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + config.sessionDays * 86400_000);
  q.run(
    `INSERT INTO sessions (token_hash, user_id, csrf, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?)`,
    sha(token), userId, csrf, expires.toISOString(), req.ip || '', String(req.get('user-agent') || '').slice(0, 300),
  );
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    expires,
    path: '/',
  });
}

export function destroySession(req, res) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) q.run('DELETE FROM sessions WHERE token_hash = ?', sha(token));
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function destroyUserSessions(userId, exceptTokenHash = null) {
  if (exceptTokenHash) q.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, exceptTokenHash);
  else q.run('DELETE FROM sessions WHERE user_id = ?', userId);
}

export function cleanupSessions() {
  q.run('DELETE FROM sessions WHERE expires_at < ?', new Date().toISOString());
}

/** قراءة الكوكيز بدون مكتبة خارجية */
export function cookieParser(req, _res, next) {
  const out = {};
  const header = req.headers.cookie;
  if (header) {
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  req.cookies = out;
  next();
}

/** تحميل المستخدم الحالي من الجلسة */
export function loadSession(req, res, next) {
  req.user = null;
  req.session = null;
  const token = req.cookies[SESSION_COOKIE];
  if (token) {
    const th = sha(token);
    const row = q.get(
      `SELECT s.token_hash, s.csrf, s.flash, s.expires_at, u.id, u.username, u.full_name, u.role,
              u.is_active, u.must_change_password, u.can_membership, u.can_project_revenue
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`, th,
    );
    if (row && row.expires_at > new Date().toISOString() && row.is_active) {
      req.session = { tokenHash: th, csrf: row.csrf };
      req.user = {
        id: row.id, username: row.username, full_name: row.full_name, role: row.role,
        isAdmin: row.role === 'admin', mustChangePassword: !!row.must_change_password,
        canMembership: row.role === 'admin' || !!row.can_membership,
        canProjectRevenue: row.role === 'admin' || !!row.can_project_revenue,
      };
      if (row.flash) {
        try { res.locals.flash = JSON.parse(row.flash); } catch { /* ignore */ }
        q.run('UPDATE sessions SET flash = NULL WHERE token_hash = ?', th);
      }
    } else if (row) {
      q.run('DELETE FROM sessions WHERE token_hash = ?', th);
    }
  }
  res.locals.user = req.user;
  res.locals.csrf = req.session?.csrf || '';
  res.locals.flash = res.locals.flash || [];
  next();
}

export function flash(req, type, message) {
  if (!req.session) return;
  const row = q.get('SELECT flash FROM sessions WHERE token_hash = ?', req.session.tokenHash);
  let list = [];
  try { list = row?.flash ? JSON.parse(row.flash) : []; } catch { list = []; }
  list.push({ type, message });
  q.run('UPDATE sessions SET flash = ? WHERE token_hash = ?', JSON.stringify(list), req.session.tokenHash);
}

// ---------- الحماية ----------
export function requireLogin(req, res, next) {
  if (!req.user) {
    if (req.method === 'GET') return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    return res.status(401).send('يجب تسجيل الدخول');
  }
  // إجبار تغيير كلمة المرور المؤقتة قبل أي شيء آخر
  if (req.user.mustChangePassword && !req.path.startsWith('/account/password') && req.path !== '/logout') {
    return res.redirect('/account/password');
  }
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user?.isAdmin) {
    return res.status(403).render('error', { title: 'غير مسموح', message: 'هذه الصفحة متاحة للمشرفين فقط.' });
  }
  next();
}

export function csrfOk(req) {
  const sent = req.get('x-csrf-token') || req.body?._csrf;
  const expected = req.session?.csrf;
  if (!sent || !expected) return false;
  const a = Buffer.from(String(sent));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** فحص CSRF لكل الطلبات غير GET (عدا النماذج متعددة الأجزاء التي تُفحص بعد multer) */
export function csrfProtect(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.is('multipart/form-data')) return next();
  if (!req.session) return next(); // صفحات الدخول/الإعداد لها حمايتها الخاصة
  if (!csrfOk(req)) return res.status(403).render('error', { title: 'انتهت صلاحية النموذج', message: 'يرجى تحديث الصفحة والمحاولة مرة أخرى.' });
  next();
}

// ---------- تحديد محاولات الدخول ----------
const attempts = new Map(); // key -> {count, until}
const MAX_ATTEMPTS = 8;
const LOCK_MS = 10 * 60_000;

export function loginBlocked(key) {
  const a = attempts.get(key);
  return !!(a && a.until && a.until > Date.now());
}
export function loginFailed(key) {
  const a = attempts.get(key) || { count: 0, until: 0 };
  a.count += 1;
  if (a.count >= MAX_ATTEMPTS) { a.until = Date.now() + LOCK_MS; a.count = 0; }
  attempts.set(key, a);
}
export function loginSucceeded(key) {
  attempts.delete(key);
}
