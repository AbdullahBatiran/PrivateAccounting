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
  user_delete: 'حذف حساب مستخدم',
  user_restore: 'استرجاع حساب مستخدم',
  user_purge: 'حذف نهائي لحساب مستخدم',
  city_create: 'إضافة مدينة',
  city_update: 'تعديل مدينة',
  branch_create: 'إضافة فرع',
  branch_update: 'تعديل فرع',
  category_create: 'إضافة تصنيف',
  category_update: 'تعديل تصنيف',
  inventory_submit: 'إرسال جرد مخزون',
  inventory_upload: 'رفع ملف جرد مخزون (للمراجعة)',
  inventory_carry: 'ترحيل المتبقي إلى بداية الشهر التالي',
  inventory_reopen: 'إعادة فتح جرد مخزون',
  inventory_edit: 'تعديل جرد مخزون (المشرف)',
  inventory_delete: 'حذف جرد مخزون',
  inventory_restore: 'استرجاع جرد مخزون',
  inventory_export: 'تصدير جرد المخزون',
  inventory_items_update: 'تحديث أصناف جرد دار',
  report_export: 'تصدير التقرير المالي',
  qoyod_post: 'إرسال قيد إلى قيود',
  qoyod_dep_post: 'إرسال قيد الإهلاك إلى قيود',
  qoyod_dep_deleted: 'حذف قيد الإهلاك من قيود',
  qoyod_update: 'تعديل قيد في قيود',
  qoyod_entry_deleted: 'قيد حُذف من برنامج قيود',
  qoyod_toggle: 'تشغيل/إيقاف الربط مع قيود',
  qoyod_map: 'تعديل حسابات الربط مع قيود',
  qoyod_accounts: 'تحديث دليل حسابات قيود',
  report_update: 'تعديل في التقرير المالي',
  report_format: 'تنسيق خلايا في التقرير المالي',
  report_row_create: 'إضافة سطر في التقرير المالي',
  report_bank_revenue: 'انعكاس إيرادات كشف البنك على التقرير المالي',
  report_row_delete: 'حذف سطر من التقرير المالي',
  report_file_add: 'إرفاق ملف في التقرير المالي',
  report_file_delete: 'إزالة مرفق من التقرير المالي',
  report_row_restore: 'استرجاع سطر في التقرير المالي',
  report_file_restore: 'استرجاع مرفق في التقرير المالي',
  backup_create: 'أخذ نسخة احتياطية',
  backup_download: 'تنزيل نسخة احتياطية',
  expense_posted: 'تقييد عملية صرف',
  expense_unposted: 'إلغاء تقييد عملية صرف',
  cases_upload: 'رفع بيان الدور (تقارير الحالات)',
  cases_download: 'تنزيل تقارير الحالات',
  cases_template: 'تحديث نماذج المستخلصات',
  cases_alias: 'ربط مدينة بدار في تقارير الحالات',
  cases_fix: 'تصحيح أو رد على تنبيه في تقارير الحالات',
  cases_extract: 'تعديل أو ملاحظات على مستخلص',
  budget_update: 'تعديل الموازنة التقديرية',
  local_content_update: 'تعديل تصنيف المحتوى المحلي',
  local_content_add: 'إضافة بند يدوي في المحتوى المحلي',
  local_content_delete: 'حذف بند يدوي من المحتوى المحلي',
  income_sync: 'قراءة مصروفات الدور من قيود',
  asset_count: 'جرد الأصول',
  fixed_asset_update: 'تعديل الأصول الثابتة',
  fixed_asset_import: 'استيراد سجل الأصول الثابتة',
  statement_bank: 'التسويات البنكية',
  statement_payroll: 'بيان ومسير الرواتب',
  statement_insurance: 'بيان التأمينات',
  statement_guards: 'بيان العاملات والحراسات الأمنية',
  invoice_read: 'قراءة فواتير بالذكاء الاصطناعي',
  invoice_edit: 'تصحيح قراءة فواتير',
  invoice_settings: 'إعدادات قراءة الفواتير',
  membership_create: 'إصدار سند اشتراك عضوية',
  membership_update: 'تعديل سند اشتراك عضوية',
  membership_delete: 'حذف سند اشتراك عضوية',
  membership_settings: 'إعدادات سندات العضوية',
  project_revenue: 'إيرادات المشاريع (متاجر، مؤسسات مانحة، منصة إحسان، أفراد)',
  payment_order_create: 'كتابة أمر صرف',
  payment_order_update: 'تعديل أمر صرف',
  payment_order_delete: 'حذف أمر صرف',
  signature_add: 'إضافة توقيع',
  signature_delete: 'حذف توقيع',
};

/** الإجراءات التي تُعد "تغييراً" (تُستخدم في فلتر سجل التغييرات) */
export const CHANGE_ACTIONS = Object.keys(ACTION_LABELS).filter(
  (a) => !['login', 'login_failed', 'logout', 'file_download', 'export_zip', 'export_excel', 'inventory_export', 'report_export'].includes(a),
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
