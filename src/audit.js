import { q } from './db.js';

export const ACTION_LABELS = {
  login: 'تسجيل دخول',
  login_failed: 'محاولة دخول فاشلة',
  logout: 'تسجيل خروج',
  password_change: 'تغيير كلمة المرور',
  setup: 'الإعداد الأولي',
  submission_create: 'رفع جديد',
  submission_update: 'تعديل بيانات إرسال',
  submission_delete: 'حذف إرسال',
  submission_restore: 'استرجاع إرسال',
  submission_purge: 'حذف نهائي لإرسال',
  file_add: 'إضافة ملف',
  file_replace: 'استبدال ملف',
  file_rename: 'إعادة تسمية ملف',
  file_delete: 'حذف ملف',
  file_restore: 'استرجاع ملف',
  file_purge: 'حذف نهائي لملف',
  file_download: 'تنزيل ملف',
  export_zip: 'تنزيل ملفات مضغوطة',
  export_excel: 'تصدير قائمة Excel',
  user_create: 'إنشاء مستخدم',
  user_update: 'تعديل مستخدم',
  user_password_reset: 'إعادة تعيين كلمة مرور',
  city_create: 'إضافة مدينة',
  city_update: 'تعديل مدينة',
  branch_create: 'إضافة فرع',
  branch_update: 'تعديل فرع',
  category_create: 'إضافة تصنيف',
  category_update: 'تعديل تصنيف',
};

/** الإجراءات التي تُعد "تغييراً" (تُستخدم في فلتر سجل التغييرات) */
export const CHANGE_ACTIONS = Object.keys(ACTION_LABELS).filter(
  (a) => !['login', 'login_failed', 'logout', 'file_download', 'export_zip', 'export_excel'].includes(a),
);

/**
 * تسجيل حدث في سجل التغييرات.
 * @param {object} req - الطلب (لاستخراج المستخدم وعنوان IP)
 * @param {object} e - { action, entityType, entityId, submissionId, summary, details }
 */
export function audit(req, e) {
  const user = e.user || req?.user || null;
  q.run(
    `INSERT INTO audit_log (user_id, username, action, entity_type, entity_id, submission_id, summary, details, ip)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    user?.id ?? null,
    user ? `${user.full_name} (${user.username})` : (e.username ?? null),
    e.action,
    e.entityType ?? null,
    e.entityId ?? null,
    e.submissionId ?? null,
    e.summary,
    e.details ? JSON.stringify(e.details) : null,
    req?.ip ?? null,
  );
}

/** يحسب الفروقات بين كائنين: { field: [قبل, بعد] } */
export function diff(before, after, labels) {
  const changes = {};
  for (const key of Object.keys(labels)) {
    const a = before[key] ?? null;
    const b = after[key] ?? null;
    if (String(a ?? '') !== String(b ?? '')) changes[labels[key]] = [a, b];
  }
  return changes;
}
