// شرح أخطاء الخادم بالعربي: ما المشكلة بالضبط، وكيف تُحل، وأين حدثت — بدل "خطأ غير متوقع"
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// الصفحة التي حدث فيها الخطأ (حسب أول الرابط)
const PAGES = [
  [/^\/admin\/cases/, 'تقارير الحالات'],
  [/^\/admin\/statements\/bank/, 'التسويات البنكية'],
  [/^\/admin\/statements/, 'بيان'],
  [/^\/admin\/report/, 'التقرير المالي'],
  [/^\/admin\/qoyod/, 'الربط مع قيود'],
  [/^\/(admin\/)?inventory/, 'جرد المخزون'],
  [/^\/admin\/assets/, 'جرد الأصول'],
  [/^\/admin\/budget/, 'الموازنة التقديرية'],
  [/^\/admin\/(vat|invoices)/, 'تقارير الضريبة الربعية'],
  [/^\/admin\/local-content/, 'المحتوى المحلي'],
  [/^\/admin\/income/, 'التحليل المالي للدور'],
  [/^\/admin\/users/, 'المستخدمون'],
  [/^\/admin\/settings|^\/admin\/branches/, 'الفروع والإعدادات'],
  [/^\/admin\/backups/, 'النسخ الاحتياطية'],
  [/^\/admin\/audit/, 'سجل التغييرات'],
  [/^\/admin\/trash/, 'المحذوفات'],
  [/^\/admin\/browse|^\/submissions|^\/files/, 'تصفح الملفات'],
  [/^\/membership/, 'سندات اشتراك العضوية'],
  [/^\/(admin\/)?project-revenue/, 'إيرادات المشاريع'],
  [/^\/payment-orders/, 'أمر الصرف'],
  [/^\/upload/, 'رفع الملفات'],
  [/^\/my/, 'السجل'],
  [/^\/admin\/?$/, 'لوحة المتابعة'],
];
// نوع العملية (حسب آخر الرابط)
const ACTIONS = [
  [/save-desktop|\/save$/, 'الحفظ في سطح المكتب'],
  [/upload/, 'رفع ملف'],
  [/delete|remove/, 'الحذف'],
  [/restore/, 'الاسترجاع'],
  [/excel|export|download|\.xlsx|\.docx|\.zip/, 'تنزيل ملف'],
  [/extract/, 'المستخلص'],
  [/edit/, 'التعديل'],
];

export function placeOf(req) {
  const p = String(req.path || req.originalUrl || '/');
  const page = PAGES.find(([re]) => re.test(p))?.[1] || 'النظام';
  const act = ACTIONS.find(([re]) => re.test(p))?.[1];
  const what = act || (req.method === 'GET' ? 'فتح الصفحة' : 'تنفيذ العملية (حفظ أو إرسال)');
  return `صفحة «${page}» — ${what}`;
}

const base = (p) => path.basename(String(p || ''));
const folder = (p) => path.basename(path.dirname(String(p || '')));
const codeOf = (err) => err?.code || err?.cause?.code || '';

/** أول سطر في كود النظام نفسه (ملف:سطر) — يساعد في معرفة مكان الخلل */
function whereInCode(err) {
  const lines = String(err?.stack || '').split('\n').slice(1);
  for (const l of lines) {
    const m = l.match(/\(?((?:file:\/\/\/)?[A-Za-z]:[\\/][^():]+|\/[^():]+):(\d+):\d+\)?\s*$/);
    if (!m) continue;
    const file = path.resolve(decodeURIComponent(m[1].replace(/^file:\/\/\//, '')));
    if (file.includes('node_modules') || !file.startsWith(ROOT)) continue;
    return `${path.relative(ROOT, file).replace(/\\/g, '/')}:${m[2]}`;
  }
  return '';
}

/**
 * يشرح الخطأ: { title, problem, fix, userFixable }
 * userFixable = سببه من خارج البرنامج (ملف مفتوح، إنترنت، ملف تالف…) ويُحل دون تعديل البرنامج
 */
export function explainError(err) {
  const code = codeOf(err);
  const msg = String(err?.message || '');
  const file = err?.path || err?.dest || '';
  if (['EBUSY', 'EPERM'].includes(code) && file) {
    return { userFixable: true, title: 'الملف مفتوح', problem: `الملف «${base(file)}» (في مجلد «${folder(file)}») مفتوح في Excel أو برنامج آخر على الجهاز، فلم يتمكن النظام من استبداله.`, fix: 'أغلقي الملف ثم أعيدي المحاولة.' };
  }
  if (code === 'EACCES' && file) {
    return { userFixable: true, title: 'لا توجد صلاحية على الملف', problem: `لا يُسمح للنظام بالكتابة على «${base(file)}» (في مجلد «${folder(file)}»).`, fix: 'تأكدي أن الملف ليس «للقراءة فقط»، وأن OneDrive انتهى من مزامنته، ثم أعيدي المحاولة.' };
  }
  if (code === 'ENOENT' && file) {
    return { userFixable: true, title: 'ملف أو مجلد غير موجود', problem: `لم يُعثر على «${base(file)}» في مجلد «${folder(file)}». ربما نُقل أو حُذف أو تغيّر اسمه.`, fix: 'تأكدي أن الملف أو المجلد موجود بنفس الاسم والمكان، ثم أعيدي المحاولة.' };
  }
  if (code === 'ENOSPC') {
    return { userFixable: true, title: 'القرص ممتلئ', problem: 'لا توجد مساحة كافية على قرص الجهاز لحفظ الملف.', fix: 'احذفي أو انقلي ملفات غير مهمة لتوفير مساحة، ثم أعيدي المحاولة.' };
  }
  if (code === 'ENAMETOOLONG') {
    return { userFixable: true, title: 'اسم الملف طويل جداً', problem: 'مسار الملف أو اسمه أطول مما يسمح به Windows.', fix: 'اختصري اسم الملف أو اسم المجلد، ثم أعيدي المحاولة.' };
  }
  if (code === 'LIMIT_FILE_SIZE') {
    return { userFixable: true, title: 'الملف كبير جداً', problem: 'حجم الملف المرفوع أكبر من الحد المسموح في النظام.', fix: 'صغّري الملف (مثلاً بضغط الصور أو حفظ PDF بجودة أقل) ثم ارفعيه مرة أخرى.' };
  }
  if (/^LIMIT_/.test(code)) {
    return { userFixable: true, title: 'مشكلة في الملفات المرفوعة', problem: `الملفات المرفوعة تتجاوز حدود النظام (${code}).`, fix: 'ارفعي عدداً أقل من الملفات في المرة الواحدة.' };
  }
  if (/database is locked|SQLITE_BUSY/i.test(msg)) {
    return { userFixable: true, title: 'قاعدة البيانات مشغولة', problem: 'كانت قاعدة البيانات مشغولة بعملية أخرى في نفس اللحظة (مثل النسخ الاحتياطي).', fix: 'انتظري ثواني قليلة ثم أعيدي المحاولة.' };
  }
  if (/UNIQUE constraint failed/i.test(msg)) {
    return { userFixable: true, title: 'بيانات مكررة', problem: 'هذا السجل موجود مسبقاً بنفس الرقم أو الاسم، والنظام لا يقبل التكرار هنا.', fix: 'ابحثي عن السجل الموجود وعدّليه بدل إضافة سجل جديد.' };
  }
  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    return { userFixable: true, title: 'السجل مرتبط بغيره', problem: 'هذا السجل مرتبط ببيانات أخرى (مثل فرع عليه رفعات)، فلا يمكن حذفه أو تغييره بهذه الطريقة.', fix: 'أوقفيه بدل حذفه، أو احذفي البيانات المرتبطة به أولاً.' };
  }
  if (['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code) || /^UND_ERR/.test(code) || err?.name === 'TimeoutError' || /fetch failed/i.test(msg)) {
    return { userFixable: true, title: 'تعذّر الاتصال بخدمة خارجية', problem: 'لم يتمكن النظام من الاتصال بخدمة على الإنترنت (مثل قيود)، أو تأخرت في الرد.', fix: 'تأكدي من اتصال الجهاز بالإنترنت، ثم أعيدي المحاولة بعد قليل.' };
  }
  if (/Unsupported file|Corrupted zip|End of data reached|invalid signature|Unsupported ZIP|zip file/i.test(msg)) {
    return { userFixable: true, title: 'ملف Excel غير صالح', problem: 'الملف المرفوع ليس ملف Excel سليماً (قد يكون تالفاً أو بصيغة أخرى غُيّر امتدادها).', fix: 'افتحي الملف في Excel واحفظيه من «حفظ باسم» بصيغة Excel (.xlsx) ثم ارفعيه مرة أخرى.' };
  }
  if (/Invalid PDF|InvalidPDFException|PDF header|password/i.test(msg) && /pdf/i.test(msg)) {
    return { userFixable: true, title: 'ملف PDF غير صالح', problem: 'ملف PDF المرفوع تالف أو محمي بكلمة مرور، فلم يتمكن النظام من قراءته.', fix: 'افتحي الملف وتأكدي أنه يعمل، واحفظيه نسخة جديدة بدون كلمة مرور، ثم ارفعيه.' };
  }
  return { userFixable: false, title: 'خطأ في البرنامج', problem: 'حدث خلل داخل البرنامج نفسه أثناء هذه العملية — ليس بسببك ولا بسبب ملفاتك.', fix: 'أرسلي هذه الرسالة (أو صورة منها) لإصلاح الخلل. يمكنك المحاولة مرة أخرى، لكن غالباً سيتكرر حتى يُصلح.' };
}

/** كل ما تعرضه صفحة الخطأ */
export function errorReport(err, req) {
  const info = explainError(err);
  return {
    ...info,
    ref: crypto.randomBytes(3).toString('hex').toUpperCase(),
    place: placeOf(req),
    tech: `${err?.name && err.name !== 'Error' ? `${err.name}: ` : ''}${String(err?.message || err).slice(0, 400)}${codeOf(err) ? ` [${codeOf(err)}]` : ''}`,
    where: whereInCode(err),
  };
}
