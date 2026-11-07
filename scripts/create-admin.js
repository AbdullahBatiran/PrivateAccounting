// إنشاء مشرف أو إعادة تعيين كلمة مروره من سطر الأوامر
// الاستخدام: npm run create-admin -- <username> "<الاسم الكامل>" <password>
import { q } from '../src/db.js';
import { hashPassword, passwordProblem } from '../src/auth.js';
import { audit } from '../src/audit.js';

const [username, fullName, password] = process.argv.slice(2);
if (!username || !fullName || !password) {
  console.log('الاستخدام: npm run create-admin -- <username> "<الاسم الكامل>" <password>');
  process.exit(1);
}
if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) {
  console.error('اسم المستخدم: 3 أحرف على الأقل، بالإنجليزية والأرقام فقط');
  process.exit(1);
}
const problem = passwordProblem(password);
if (problem) { console.error(problem); process.exit(1); }

const existing = q.get('SELECT id FROM users WHERE username = ?', username);
if (existing) {
  q.run(`UPDATE users SET password_hash = ?, role = 'admin', is_active = 1, full_name = ? WHERE id = ?`, hashPassword(password), fullName, existing.id);
  q.run('DELETE FROM sessions WHERE user_id = ?', existing.id);
  audit(null, { user: null, username: 'سطر الأوامر', action: 'user_password_reset', entityType: 'user', entityId: existing.id, summary: `إعادة تعيين كلمة مرور ${fullName} (${username}) وجعله مشرفاً من سطر الأوامر` });
  console.log(`تم تحديث المشرف ${username}`);
} else {
  const r = q.run(`INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?, 'admin')`, username, fullName, hashPassword(password));
  audit(null, { user: null, username: 'سطر الأوامر', action: 'user_create', entityType: 'user', entityId: Number(r.lastInsertRowid), summary: `إنشاء مشرف ${fullName} (${username}) من سطر الأوامر` });
  console.log(`تم إنشاء المشرف ${username}`);
}
