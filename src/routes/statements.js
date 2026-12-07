// صفحة "بيان": التسويات البنكية، بيان ومسير الرواتب وملف البنك، بيان التأمينات، بيان العاملات والحراسات الأمنية
import { Router } from 'express';
import { requireLogin, requireAdmin } from '../auth.js';
import { config } from '../config.js';
import { router as bankRouter } from '../statements/bank/routes.js';
import { router as payrollRouter } from '../statements/payroll/routes.js';
import { router as insuranceRouter } from '../statements/insurance/routes.js';
import { router as guardsRouter } from '../statements/guards/routes.js';

export const router = Router();
router.use('/admin/statements', requireLogin, requireAdmin);

export const OPTIONS = [
  { key: 'bank', href: '/admin/statements/bank', icon: 'excel', title: 'التسويات البنكية', desc: 'تصنيف إيرادات كشف البنك، ومطابقة مصروفاته مع قيود وذكر الاختلافات.' },
  { key: 'payroll', href: '/admin/statements/payroll', icon: 'users', title: 'بيان ومسير الرواتب', desc: 'مسير الرواتب، وملف البنك للرواتب، وبيان رواتب الموظفات مصنفاً بالأقسام والمدن.' },
  { key: 'insurance', href: '/admin/statements/insurance', icon: 'file', title: 'بيان التأمينات', desc: 'بيان تأمينات الموظفات من الفاتورة التفصيلية للتأمينات، مطابقاً لمستحقات الشهر.' },
  { key: 'guards', href: '/admin/statements/guards', icon: 'branch', title: 'بيان العاملات والحراسات الأمنية', desc: 'بيان حراسات وعاملات الصقور من فواتير المؤسسة، مجمعاً بالمدن ومطابقاً لإجمالي الفواتير.' },
];

router.get('/admin/statements', (req, res) => {
  res.render('admin/statements/index', { title: 'بيان', options: OPTIONS, desktopOn: !!config.monthlyDir });
});

router.use(bankRouter);
router.use(payrollRouter);
router.use(insuranceRouter);
router.use(guardsRouter);
