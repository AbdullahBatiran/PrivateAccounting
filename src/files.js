import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { config } from './config.js';

// الامتدادات المسموحة ونوعها
const EXT = {
  '.pdf': { kind: 'pdf', mime: 'application/pdf', magic: 'pdf' },
  '.jpg': { kind: 'image', mime: 'image/jpeg', magic: 'jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg', magic: 'jpeg' },
  '.png': { kind: 'image', mime: 'image/png', magic: 'png' },
  '.gif': { kind: 'image', mime: 'image/gif', magic: 'gif' },
  '.webp': { kind: 'image', mime: 'image/webp', magic: 'webp' },
  '.heic': { kind: 'image', mime: 'image/heic', magic: 'heic' },
  '.heif': { kind: 'image', mime: 'image/heif', magic: 'heic' },
  '.xlsx': { kind: 'excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', magic: 'zip' },
  '.xlsm': { kind: 'excel', mime: 'application/vnd.ms-excel.sheet.macroEnabled.12', magic: 'zip' },
  '.xls': { kind: 'excel', mime: 'application/vnd.ms-excel', magic: 'ole' },
  '.csv': { kind: 'csv', mime: 'text/csv', magic: 'text' },
};

export const ACCEPT_ATTR = Object.keys(EXT).join(',');
export const ALLOWED_LABEL = 'صور (JPG, PNG, WEBP, HEIC) أو PDF أو Excel (XLSX, XLS, CSV)';

// الصور التي يستطيع المتصفح عرضها مباشرة
export const BROWSER_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

function checkMagic(buf, type) {
  const at = (off, bytes) => bytes.every((b, i) => buf[off + i] === b);
  const ascii = (off, s) => buf.toString('latin1', off, off + s.length) === s;
  switch (type) {
    case 'pdf': return buf.indexOf('%PDF-') >= 0 && buf.indexOf('%PDF-') < 1024;
    case 'jpeg': return at(0, [0xff, 0xd8, 0xff]);
    case 'png': return at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'gif': return ascii(0, 'GIF87a') || ascii(0, 'GIF89a');
    case 'webp': return ascii(0, 'RIFF') && ascii(8, 'WEBP');
    case 'heic': return ascii(4, 'ftyp') && ['heic', 'heix', 'hevc', 'mif1', 'msf1', 'heis'].includes(buf.toString('latin1', 8, 12));
    case 'zip': return at(0, [0x50, 0x4b, 0x03, 0x04]);
    case 'ole': return at(0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    case 'text': return buf.length > 0 && !buf.subarray(0, 8192).includes(0);
    default: return false;
  }
}

/** multer يكتب في مجلد مؤقت، ثم نتحقق من المحتوى وننقل الملف */
export const upload = multer({
  storage: multer.diskStorage({
    destination: config.tmpDir,
    filename: (_req, _file, cb) => cb(null, crypto.randomUUID()),
  }),
  limits: {
    fileSize: config.maxFileMB * 1024 * 1024,
    files: config.maxFilesPerUpload,
    fields: 50,
    fieldSize: 100 * 1024,
  },
  defParamCharset: 'utf8',
});

/** يصلح أسماء الملفات العربية إن وصلت بترميز latin1 */
export function fixName(name) {
  let n = String(name || 'file');
  if (/[\u00c0-\u00ff]/.test(n)) {
    const decoded = Buffer.from(n, 'latin1').toString('utf8');
    if (!decoded.includes('\ufffd')) n = decoded;
  }
  n = n.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim();
  return n.slice(0, 200) || 'file';
}

export function cleanupTemp(files) {
  for (const f of files || []) {
    try { fs.rmSync(f.path, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * يتحقق من الملف المؤقت وينقله إلى التخزين الدائم.
 * يُرجع بيانات الملف أو يرمي خطأ برسالة عربية.
 */
export function validateAndStore(tmpFile) {
  const originalName = fixName(tmpFile.originalname);
  const ext = path.extname(originalName).toLowerCase();
  const info = EXT[ext];
  if (!info) throw new UserError(`نوع الملف غير مسموح: ${originalName}. المسموح: ${ALLOWED_LABEL}`);
  if (!tmpFile.size) throw new UserError(`الملف فارغ: ${originalName}`);
  const capMB = info.kind === 'excel' || info.kind === 'csv' ? config.maxSheetMB : info.kind === 'image' ? config.maxImageMB : config.maxFileMB;
  if (tmpFile.size > capMB * 1024 * 1024) throw new UserError(`حجم الملف ${originalName} أكبر من المسموح لهذا النوع (${capMB} م.ب)`);

  const fd = fs.openSync(tmpFile.path, 'r');
  const head = Buffer.alloc(8192);
  const read = fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  if (!checkMagic(head.subarray(0, read), info.magic)) {
    throw new UserError(`محتوى الملف لا يطابق امتداده (قد يكون تالفاً): ${originalName}`);
  }

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tmpFile.path)).digest('hex');
  const now = new Date();
  const sub = path.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'));
  fs.mkdirSync(path.join(config.uploadDir, sub), { recursive: true });
  const storedName = path.join(sub, `${crypto.randomUUID()}${ext}`);
  fs.renameSync(tmpFile.path, path.join(config.uploadDir, storedName));

  return { originalName, storedName, kind: info.kind, mime: info.mime, size: tmpFile.size, sha256 };
}

export function storedPath(storedName) {
  const p = path.resolve(config.uploadDir, storedName);
  if (!p.startsWith(path.resolve(config.uploadDir) + path.sep)) throw new Error('bad path');
  return p;
}

export function removeStored(storedName) {
  try { fs.rmSync(storedPath(storedName), { force: true }); } catch { /* ignore */ }
}

export function contentDisposition(type, filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export class UserError extends Error {}

/**
 * حارس طلبات الرفع (قبل multer): يرفض الطلب الأكبر من الحد الكلي، ويحد عدد الرفعات المتزامنة،
 * ويمنع الرفع إن كانت المساحة الحرة على القرص أقل من الحد الأدنى، حتى لا يتأثر الخادم واستقراره.
 */
let activeUploads = 0;
export function uploadGuard(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  const refuse = (status, message) => {
    req.resume(); // تجاهل بقية الجسم
    if (req.get('accept')?.includes('application/json') || req.xhr) return res.status(status).json({ ok: false, error: message });
    return res.status(status).render('error', { title: 'تعذّر الرفع', message });
  };
  const len = Number(req.get('content-length') || 0);
  if (len > config.maxRequestMB * 1024 * 1024) return refuse(413, `حجم الرفع كله أكبر من المسموح (${config.maxRequestMB} م.ب). قسّمي الملفات على أكثر من رفعة.`);
  try {
    const st = fs.statfsSync(config.dataDir);
    if (st.bavail * st.bsize < config.minFreeDiskMB * 1024 * 1024) return refuse(507, 'المساحة الحرة على قرص الخادم قليلة، فأُوقف الرفع مؤقتاً. احذفي نسخاً احتياطية قديمة أو وسّعي القرص.');
  } catch { /* نظام لا يدعم statfs: يُتجاوز الفحص */ }
  if (activeUploads >= config.maxConcurrentUploads) return refuse(503, 'الخادم يستقبل رفعات أخرى الآن. انتظري قليلاً ثم أعيدي المحاولة.');
  activeUploads += 1;
  let done = false;
  const release = () => { if (!done) { done = true; activeUploads -= 1; } };
  res.on('finish', release); res.on('close', release);
  next();
}

/** يحذف الملفات المؤقتة القديمة المتبقية (مثلاً بعد انقطاع رفع) */
export function cleanupTmpDir() {
  const cutoff = Date.now() - 6 * 3600_000;
  for (const name of fs.readdirSync(config.tmpDir)) {
    const p = path.join(config.tmpDir, name);
    try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true }); } catch { /* ignore */ }
  }
}
