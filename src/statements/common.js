// أدوات مشتركة لصفحة "بيان": مجلد رواتب الشهر على سطح المكتب، ترتيب المدن الثابت، الأقسام، والحفظ الآمن
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q } from '../db.js';

/** أسماء الأشهر كما تكتبها المشرفة في المجلدات والملفات (إبريل بهمزة) */
export const MONTHS = ['يناير', 'فبراير', 'مارس', 'إبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
export const monthName = (period) => MONTHS[Number(String(period).slice(5, 7)) - 1];
export const yearOf = (period) => Number(String(period).slice(0, 4));

/** ترتيب المدن الثابت في جداول الإجماليات (المدن الجديدة في الآخر) */
export const CITY_ORDER = ['جدة', 'الرياض', 'تبوك', 'سكاكا', 'المدينة', 'جازان', 'حائل', 'عسير', 'عرعر', 'نجران', 'الدمام', 'الباحة', 'الأحساء', 'القصيم'];
export const cityRank = (c) => { const i = CITY_ORDER.indexOf(normCity(c)); return i < 0 ? 100 : i; };
/** توحيد كتابة المدينة: جده→جدة، أبها→عسير، المدينة المنورة→المدينة، الاحساء→الأحساء */
export function normCity(c) {
  const s = String(c || '').replace(/^دار\s+/, '').replace(/\s+/g, ' ').trim();
  const map = { جده: 'جدة', أبها: 'عسير', ابها: 'عسير', 'المدينة المنورة': 'المدينة', الاحساء: 'الأحساء', 'الجوف': 'سكاكا' };
  return map[s] || s;
}

/** أقسام بيان الرواتب وبيان التأمينات بترتيبها */
export const SECTIONS = [
  { key: 'admin', label: 'قسم الإدارة', city: false },
  { key: 'hq_cases', label: 'قسم جلسات الحالات (للمقر الرئيسي)', city: false },
  { key: 'activity', label: 'قسم النشاط', city: false },
  { key: 'shelter_cases', label: 'قسم جلسات الحالات (لدور الايواء)', city: true },
  { key: 'shelter', label: 'قسم موظفات دور الايواء', city: true },
];

/**
 * مجلد "رواتب {الشهر}" لشهر على سطح المكتب: <سطح المكتب>\<السنة>\<رقم الشهر><اسمه>\رواتب <الشهر>
 * يُستخدم مجلد الشهر الموجود (لا يُنشأ مجلد جديد في سطح المكتب)، ويُنشأ مجلد الرواتب فقط إن لم يوجد عند create.
 */
export function salaryFolder(period, { create = false } = {}) {
  if (!config.monthlyDir) return null;
  const y = yearOf(period); const m = Number(String(period).slice(5, 7)); const name = monthName(period);
  const yearDir = path.join(config.monthlyDir, String(y));
  const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  const alt = name.replace('إبريل', 'ابريل');
  const monthDir = dirs(yearDir).find((n) => new RegExp(`^0?${m}(?!\\d)`).test(n.trim()) || n.includes(name) || n.includes(alt));
  const base = monthDir ? path.join(yearDir, monthDir) : path.join(yearDir, `${m}${name}`);
  const sal = dirs(base).filter((n) => /رواتب/.test(n)).sort()[0] || `رواتب ${name}`;
  const dir = path.join(base, sal);
  if (create) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** ملف من مجلد رواتب الشهر بنمط اسم (أحدث تعديل)، أو null */
export function findInSalaryFolder(period, re) {
  const dir = salaryFolder(period);
  if (!dir) return null;
  try {
    const files = fs.readdirSync(dir).filter((f) => re.test(f) && !f.startsWith('~$'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    return files.length ? path.join(dir, files[0].f) : null;
  } catch { return null; }
}

/**
 * يحفظ ملفاً في مجلد رواتب الشهر. الملف الموجود بنفس الاسم تُحفظ نسخة منه داخل النظام قبل استبداله.
 * يُرجع { file, replaced }
 */
export function saveToSalaryFolder(period, name, buf) {
  const dir = salaryFolder(period, { create: true });
  if (!dir) throw new Error('لم يُحدد مجلد سطح المكتب في إعدادات النظام');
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

/** ملف مُنشأ محفوظ مؤقتاً في النظام للمعاينة والتنزيل قبل الحفظ في سطح المكتب */
export function stashOutput(kind, period, name, buf) {
  const dir = path.join(config.dataDir, 'statements', kind, period);
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.randomUUID();
  fs.writeFileSync(path.join(dir, `${id}.xlsx`), buf);
  q.run('INSERT INTO statement_outputs (id, kind, period, name, stored) VALUES (?,?,?,?,?)', id, kind, period, name, path.join(dir, `${id}.xlsx`));
  return id;
}
export const getOutput = (id) => q.get('SELECT * FROM statement_outputs WHERE id = ?', String(id || ''));

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** تقريب لأقرب ريال (النصف للأعلى) */
export const roundHalfUp = (n) => Math.floor((Number(n) || 0) + 0.5 + 1e-9);
