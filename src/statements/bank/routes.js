// التسويات البنكية: رفع كشف البنك (PDF — بنك البلاد أو الأهلي الرئيسي) وكشف حساب البنك من قيود (Excel) لكل شهر، وتصنيف الإيرادات ومطابقة المصروفات
// الأهلي: تُستثنى حوالات وزارة المالية، وتُطابق اشتراكات العضوية بسنداتها، والباقي تبرعات عامة (ويُفصل ما يبلغ 10,000 فأكثر)
// قيود للقراءة فقط: لا يُرسل أي شيء إلى قيود.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import { q, db } from '../../db.js';
import { config } from '../../config.js';
import { flash, csrfOk } from '../../auth.js';
import { audit } from '../../audit.js';
import { upload, cleanupTemp, fixName, contentDisposition } from '../../files.js';
import { currentPeriod, isValidPeriod, fmtPeriod, fmtDateTime, fmtAmount, str, MONTHS_AR } from '../../util.js';
import { salaryFolder, monthName } from '../common.js';
import { parseAlbiladItems, pdfItems } from './bankPdf.js';
import { parseAhliItems } from './ahliPdf.js';
import { parseQoyodStatement, diffVersions } from './qoyod.js';
import { reconcile, compareRuns, PROFILES } from './reconcile.js';
import { vouchersAround, matchMembership } from '../../membership.js';
import { bankRecXlsx, fileNameFor } from './excel.js';
import { syncRevenues, syncMessage, monthsOfUpload, monthsOfPeriod } from './revenueSync.js';

export const router = Router();

db.exec(`
CREATE TABLE IF NOT EXISTS bank_rec_uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period TEXT NOT NULL,
  kind TEXT NOT NULL, -- bank | qoyod
  original_name TEXT NOT NULL,
  stored TEXT NOT NULL,
  parsed TEXT NOT NULL,
  uploaded_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS bank_rec_uploads_period ON bank_rec_uploads (period, kind);
CREATE TABLE IF NOT EXISTS bank_rec_decisions (
  period TEXT NOT NULL,
  bank_key TEXT NOT NULL,
  decision TEXT NOT NULL, -- donation | custody
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (period, bank_key)
);
`);
// الحساب البنكي لكل ملف: albilad (الافتراضي للملفات القديمة) أو ahli (الأهلي الرئيسي)
if (!db.prepare('PRAGMA table_info(bank_rec_uploads)').all().some((c) => c.name === 'bank')) {
  db.exec("ALTER TABLE bank_rec_uploads ADD COLUMN bank TEXT NOT NULL DEFAULT 'albilad'");
}

const BASE = '/admin/statements/bank';
export const BANKS = { albilad: { key: 'albilad', label: 'بنك البلاد', file: 'بنك البلاد', qoyodRe: /البلاد/ }, ahli: { key: 'ahli', label: 'البنك الأهلي (الرئيسي)', file: 'البنك الأهلي', qoyodRe: /الأهلي|الاهلي/ } };
const pickBank = (v) => (BANKS[v] ? v : 'albilad');
const back = (period, bank = 'albilad') => `${BASE}?period=${period}${bank !== 'albilad' ? `&bank=${bank}` : ''}`;
const pickPeriod = (v) => (isValidPeriod(v) ? v : currentPeriod());
const uploadsDir = (period) => path.join(config.dataDir, 'statements', 'bank', 'uploads', period);

const versions = (period, kind, bank = 'albilad') => q.all(
  `SELECT b.*, u.full_name AS uploader FROM bank_rec_uploads b LEFT JOIN users u ON u.id = b.uploaded_by
    WHERE b.period = ? AND b.kind = ? AND b.bank = ? AND b.deleted_at IS NULL ORDER BY b.id DESC`, period, kind, bank,
);
const parsedOf = (row) => (row ? JSON.parse(row.parsed) : null);
const decisionsFor = (period) => new Map(q.all('SELECT bank_key, decision FROM bank_rec_decisions WHERE period = ?', period).map((d) => [d.bank_key, d.decision]));

/**
 * بصمة آخر تغيير في تسوية شهر وبنك: تتغير عند رفع ملف أو حذفه، أو تصنيف إيداع،
 * أو (للأهلي) تعديل سندات العضوية — لتتحدث الصفحة المفتوحة عند كل المشرفات في نفس الوقت
 */
export function recStamp(period, bankKey) {
  const u = q.get('SELECT COUNT(*) n, MAX(id) mx, MAX(deleted_at) del FROM bank_rec_uploads WHERE period = ? AND bank = ?', period, bankKey);
  const d = q.get('SELECT COUNT(*) n, MAX(updated_at) mx FROM bank_rec_decisions WHERE period = ?', period);
  const m = bankKey === 'ahli' ? q.get('SELECT COUNT(*) n, MAX(id) mx, MAX(COALESCE(updated_at, created_at)) up, MAX(deleted_at) del FROM membership_vouchers') : null;
  return crypto.createHash('sha1').update(JSON.stringify([u, d, m])).digest('hex').slice(0, 16);
}

/** كل ما تحتاجه الصفحة وملف Excel لشهر */
export function loadPeriod(period, bankKey = 'albilad') {
  const bankV = versions(period, 'bank', bankKey); const qoyodV = versions(period, 'qoyod', bankKey);
  const bank = parsedOf(bankV[0]); const qoyod = parsedOf(qoyodV[0]); const prevQoyod = parsedOf(qoyodV[1]);
  const decisions = decisionsFor(period);
  const profile = PROFILES[bankKey] || PROFILES.albilad;
  // الأهلي: سندات اشتراك العضوية تُطابق بإيداعات الكشف، والمطابَق يُحسب اشتراكات عضوية
  const membership = bankKey === 'ahli' && bank ? matchMembership(vouchersAround(bank.meta.from, bank.meta.to), bank.rows, bank.meta) : null;
  const opts = { decisions, profile, forced: membership?.forced };
  let report = null; let compare = null; let diff = null;
  if (bank && qoyod) {
    report = reconcile(bank, qoyod, opts);
    if (membership) report.membership = membership;
    if (prevQoyod) {
      compare = compareRuns(reconcile(bank, prevQoyod, opts), report);
      diff = diffVersions(prevQoyod.lines, qoyod.lines);
    }
  }
  return { bankV, qoyodV, bank, qoyod, report, compare, diff, decisions, membership, profile };
}

/** يحفظ في مجلد الشهر على سطح المكتب (لا يُنشأ مجلد شهر جديد). الملف الموجود بنفس الاسم تُحفظ نسخة منه داخل النظام أولاً */
export function saveToMonthFolder(period, name, buf) {
  const sal = salaryFolder(period);
  if (!sal) throw new Error('لم يُحدد مجلد سطح المكتب في إعدادات النظام');
  const dir = path.dirname(sal);
  if (!fs.existsSync(dir)) throw new Error(`مجلد شهر ${monthName(period)} غير موجود على سطح المكتب (${path.relative(config.monthlyDir, dir)}). أنشئيه أولاً ثم أعيدي الحفظ.`);
  const file = path.join(dir, name);
  let replaced = false;
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file).equals(buf)) return { file, replaced: false };
    const keep = path.join(config.dataDir, 'backups', 'desktop-replaced', new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(keep, { recursive: true });
    fs.copyFileSync(file, path.join(keep, name));
    replaced = true;
  }
  fs.writeFileSync(file, buf);
  return { file, replaced };
}

function yearChoices(period) {
  const cur = Number(currentPeriod().slice(0, 4));
  const set = new Set([Number(period.slice(0, 4))]);
  for (let y = 2024; y <= cur + 1; y++) set.add(y);
  return [...set].sort((a, b) => b - a);
}

router.get(BASE, (req, res) => {
  const ym = /^\d{4}$/.test(str(req.query.year, 4)) && /^(0[1-9]|1[0-2])$/.test(str(req.query.month, 2)) ? `${str(req.query.year, 4)}-${str(req.query.month, 2)}` : '';
  const period = pickPeriod(ym || str(req.query.period, 7));
  const bankKey = pickBank(str(req.query.bank, 10));
  let data; let loadError = null;
  try { data = loadPeriod(period, bankKey); } catch (e) {
    console.error('bank rec', e);
    loadError = 'تعذّر بناء التسوية من الملفات المرفوعة.';
    data = { bankV: versions(period, 'bank', bankKey), qoyodV: versions(period, 'qoyod', bankKey), profile: PROFILES[bankKey] };
  }
  let desktopPath = '';
  if (config.monthlyDir) { const d = path.dirname(salaryFolder(period)); desktopPath = `${path.relative(config.monthlyDir, d)}${fs.existsSync(d) ? '' : ' (غير موجود)'}`; }
  res.render('admin/statements/bank', {
    title: 'التسويات البنكية', period, monthNames: MONTHS_AR, years: yearChoices(period), ...data, loadError,
    fileName: fileNameFor(period, BANKS[bankKey].file), desktopPath, fmtAmount, fmtPeriod, fmtDateTime, bankKey, BANKS,
    stamp: recStamp(period, bankKey),
  });
});

// الصفحة المفتوحة تسأل كل قليل: هل تغيّرت التسوية؟ (رفع/حذف/تصنيف من أي مشرفة)
router.get(`${BASE}/stamp`, (req, res) => {
  const period = pickPeriod(str(req.query.period, 7));
  res.set('Cache-Control', 'no-store').json({ stamp: recStamp(period, pickBank(str(req.query.bank, 10))) });
});

// ---------- رفع الملفين ----------
router.post(`${BASE}/upload`, (req, res) => {
  upload.fields([{ name: 'bank', maxCount: 1 }, { name: 'qoyod', maxCount: 1 }])(req, res, async (err) => {
    const tmp = [...(req.files?.bank || []), ...(req.files?.qoyod || [])];
    let period = pickPeriod(str(req.body?.period, 7));
    let bankKey = pickBank(str(req.body?.bank, 10));
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back(period, bankKey)); };
    if (err) return fail('تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!tmp.length) return fail('اختاري كشف البنك (PDF) أو كشف الحساب من قيود (Excel)');
    const msgs = [];
    try {
      const store = (f, kind, parsed, filePeriod) => {
        const name = fixName(f.originalname);
        const dir = uploadsDir(filePeriod); fs.mkdirSync(dir, { recursive: true });
        const stored = path.join(dir, `${crypto.randomUUID()}${path.extname(name).toLowerCase()}`);
        fs.copyFileSync(f.path, stored);
        const ins = q.run('INSERT INTO bank_rec_uploads (period, kind, original_name, stored, parsed, uploaded_by, bank) VALUES (?,?,?,?,?,?,?)',
          filePeriod, kind, name, stored, JSON.stringify(parsed), req.user?.id ?? null, bankKey);
        audit(req, { action: 'statement_bank', entityType: 'bank_rec', summary: `رفع ${kind === 'bank' ? `كشف ${BANKS[bankKey].label}` : `كشف حساب ${BANKS[bankKey].label} من قيود`} لشهر ${fmtPeriod(filePeriod)}: ${name}` });
        return Number(ins.lastInsertRowid);
      };
      for (const f of req.files?.bank || []) {
        const buf = fs.readFileSync(f.path);
        if (buf.indexOf('%PDF-') < 0 || buf.indexOf('%PDF-') > 1024) throw new Error('كشف البنك لازم يكون ملف PDF (كشف البلاد نت للأعمال أو كشف الحسابات الجارية من الأهلي)');
        // يُعرف البنك من محتوى الملف نفسه
        const pages = await pdfItems(buf);
        const ahli = parseAhliItems(pages);
        let parsed;
        if (ahli.isAhli) {
          parsed = ahli; bankKey = 'ahli';
          if (!parsed.rows.length) throw new Error('لم تُقرأ أي عملية من كشف الأهلي. تأكدي أنه كشف "الحسابات الجارية" بصيغة PDF.');
        } else {
          parsed = parseAlbiladItems(pages); bankKey = 'albilad';
          if (!parsed.isAlbilad || !parsed.rows.length) throw new Error('الملف ليس كشف "عمليات البلاد نت للأعمال" ولا كشف "الحسابات الجارية" من البنك الأهلي، أو لم تُقرأ منه عمليات.');
        }
        const fp = parsed.meta.from ? parsed.meta.from.slice(0, 7) : period;
        if (fp !== period) msgs.push(`كشف البنك لفترة ${parsed.meta.from} – ${parsed.meta.to}، فحُفظ لشهر ${fmtPeriod(fp)}.`);
        const upId = store(f, 'bank', parsed, fp); period = fp;
        msgs.push(`كشف ${BANKS[bankKey].label}: ${parsed.rows.length} عملية${parsed.checks.balanceMismatches || !parsed.checks.sumOk ? ' (فيه ملاحظات على الأرصدة)' : '، والأرصدة مطابقة'}.`);
        msgs.push(syncMessage(syncRevenues(req, bankKey, monthsOfUpload(upId))));
      }
      for (const f of req.files?.qoyod || []) {
        const name = fixName(f.originalname);
        if (!/\.xlsx?$/i.test(name)) throw new Error('كشف الحساب من قيود لازم يكون ملف Excel');
        const parsed = parseQoyodStatement(fs.readFileSync(f.path), { expect: BANKS[bankKey].qoyodRe, bankName: BANKS[bankKey].label });
        const fp = parsed.from ? parsed.from.slice(0, 7) : period;
        if (fp !== period) msgs.push(`كشف قيود لفترة ${parsed.from} – ${parsed.to}، فحُفظ لشهر ${fmtPeriod(fp)}.`);
        const prev = versions(fp, 'qoyod', bankKey)[0];
        store(f, 'qoyod', parsed, fp); period = fp;
        msgs.push(`كشف قيود: ${parsed.lines.length} سطراً${prev ? ' (نسخة أحدث — قورنت بالنسخة السابقة)' : ''}.`);
      }
    } catch (e) {
      if (!(e instanceof Error) || !/[؀-ۿ]/.test(e.message)) console.error('bank rec upload', e);
      return fail(/[؀-ۿ]/.test(e?.message || '') ? e.message : 'تعذّرت قراءة الملف.');
    }
    cleanupTemp(tmp);
    flash(req, 'success', msgs.join(' '));
    res.redirect(back(period, bankKey));
  });
});

// تنزيل الملف المرفوع كما هو
router.get(`${BASE}/source/:id`, (req, res) => {
  const row = q.get('SELECT * FROM bank_rec_uploads WHERE id = ? AND deleted_at IS NULL', Number(req.params.id) || 0);
  if (!row || !fs.existsSync(row.stored)) return res.status(404).send('الملف غير موجود');
  res.setHeader('Content-Type', row.kind === 'bank' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', contentDisposition(row.kind === 'bank' ? 'inline' : 'attachment', row.original_name));
  res.send(fs.readFileSync(row.stored));
});

// حذف نسخة مرفوعة بالخطأ (تبقى في النظام مخفية)
router.post(`${BASE}/upload/:id/delete`, (req, res) => {
  const row = q.get('SELECT * FROM bank_rec_uploads WHERE id = ? AND deleted_at IS NULL', Number(req.params.id) || 0);
  const period = row?.period || pickPeriod(str(req.body?.period, 7));
  const bankKey = row?.bank || pickBank(str(req.body?.bank, 10));
  if (row) {
    q.run("UPDATE bank_rec_uploads SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", row.id);
    audit(req, { action: 'statement_bank', entityType: 'bank_rec', entityId: row.id, summary: `حذف ملف من التسوية البنكية لشهر ${fmtPeriod(period)}: ${row.original_name}` });
    const done = row.kind === 'bank' ? ` ${syncMessage(syncRevenues(req, bankKey, monthsOfUpload(row.id)))}` : '';
    flash(req, 'success', `حُذف ${row.original_name} من تسوية الشهر.${done}`);
  }
  res.redirect(back(period, bankKey));
});

// قرار: إيراد من شخص صُرف له في نفس الشهر — تبرع (الافتراضي) أو إرجاع عهدة
router.post(`${BASE}/decision`, (req, res) => {
  const period = pickPeriod(str(req.body?.period, 7));
  const bankKey = pickBank(str(req.body?.bank, 10));
  const key = str(req.body?.key, 200); const decision = str(req.body?.decision, 20) === 'custody' ? 'custody' : 'donation';
  if (key) {
    q.run(`INSERT INTO bank_rec_decisions (period, bank_key, decision) VALUES (?,?,?)
      ON CONFLICT(period, bank_key) DO UPDATE SET decision = excluded.decision, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`, period, key, decision);
    audit(req, { action: 'statement_bank', entityType: 'bank_rec', summary: `تصنيف إيداع ${key.split('|')[0]} لشهر ${fmtPeriod(period)}: ${decision === 'custody' ? 'إرجاع عهدة' : 'تبرعات'}` });
    syncRevenues(req, bankKey, monthsOfPeriod(bankKey, period)); // إرجاع العهدة ليس إيراداً
  }
  res.redirect(`${back(period, bankKey)}#revenue`);
});

function buildFile(period, bankKey) {
  const d = loadPeriod(period, bankKey);
  if (!d.report) return null;
  return bankRecXlsx(period, d.report, d.bank, d.qoyod);
}

router.get(`${BASE}/excel`, (req, res) => {
  const period = pickPeriod(str(req.query.period, 7));
  const bankKey = pickBank(str(req.query.bank, 10));
  const buf = buildFile(period, bankKey);
  if (!buf) { flash(req, 'error', 'ارفعي كشف البنك وكشف قيود أولاً'); return res.redirect(back(period, bankKey)); }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', contentDisposition('attachment', fileNameFor(period, BANKS[bankKey].file)));
  res.send(buf);
});

router.post(`${BASE}/save`, (req, res) => {
  const period = pickPeriod(str(req.body?.period, 7));
  const bankKey = pickBank(str(req.body?.bank, 10));
  try {
    const buf = buildFile(period, bankKey);
    if (!buf) throw new Error('ارفعي كشف البنك وكشف قيود أولاً');
    const { file, replaced } = saveToMonthFolder(period, fileNameFor(period, BANKS[bankKey].file), buf);
    audit(req, { action: 'statement_bank', entityType: 'bank_rec', summary: `حفظ التسوية البنكية (${BANKS[bankKey].label}) لشهر ${fmtPeriod(period)} في سطح المكتب` });
    flash(req, 'success', `حُفظ الملف في سطح المكتب: ${path.relative(config.monthlyDir, file)}${replaced ? ' (استُبدل الملف السابق بعد حفظ نسخة منه داخل النظام)' : ''}`);
  } catch (e) {
    if (!/[؀-ۿ]/.test(e?.message || '')) console.error('bank rec save', e);
    flash(req, 'error', /[؀-ۿ]/.test(e?.message || '') ? e.message : 'تعذّر الحفظ في سطح المكتب');
  }
  res.redirect(back(period, bankKey));
});
