// Unit tests only: in-memory DB, scheduled work and mail transport. No real DB/SMTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createPasswordResetLinkHandler, createCompletePasswordResetHandler, resetLink, REQUEST_MESSAGE } = require('../services/passwordResetService');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const copy = value => structuredClone(value);
function harness() {
  let time = Date.UTC(2026, 0, 1), sequence = 1, rowId = 100, gate = Promise.resolve();
  const h = { jobs: [], mail: [], logs: [], failures: 0, calls: [], errors: [], hashCalls: 0, fail: null,
    users: [
      { id: 1, organizationId: 10, organizationName: 'Example Hotel', email: 'sample@example.invalid', username: 'sample_admin', role: 'admin', active: true, approval: 'approved', organizationActive: true, value: 'UNCHANGED_FAKE_VALUE' },
      { id: 2, organizationId: 20, organizationName: 'Example Office', email: 'sample@example.invalid', username: 'sample_inspector', role: 'user', active: true, approval: 'approved', organizationActive: true, value: 'OTHER_FAKE_VALUE' },
      { id: 3, organizationId: 30, organizationName: 'Other Tenant', email: 'other@example.invalid', username: 'other_user', role: 'user', active: true, approval: 'approved', organizationActive: true, value: 'OTHER_FAKE_VALUE' },
    ], tokens: [], sessions: [{ user_id: 1 }, { user_id: 2 }, { user_id: 3 }] };
  const eligible = u => u.active && u.approval === 'approved' && u.organizationActive !== false;
  const usable = hash => h.tokens.find(t => t.token_hash === hash && !t.used && Date.parse(t.expires_at) > time);
  async function query(sql, params) {
    const q = sql.replace(/\s+/g, ' ').trim(); h.calls.push({ sql: q, params: copy(params) });
    if (h.fail && q.includes(h.fail)) throw new Error('FAKE_PRIVATE_DB_DETAIL');
    if (q.startsWith('SELECT id FROM users')) { assert.match(q, /FOR NO KEY UPDATE$/); return { rows: [{ id: params[0] }] }; }
    if (q.startsWith('INSERT INTO password_reset_tokens')) { assert.match(q, /RETURNING id$/); const t = { id: rowId++, user_id: params[0], token_hash: params[1], expires_at: params[2], used: false }; h.tokens.push(t); return { rows: [{ id: t.id }] }; }
    if (q.startsWith('UPDATE password_reset_tokens')) {
      for (const t of h.tokens) if (!t.used && (q.includes('id = ANY') ? params[0].includes(t.id) : t.user_id === params[0])) t.used = true;
      return { rows: [] };
    }
    if (q.startsWith('SELECT u.id')) {
      assert.match(q, /FOR NO KEY UPDATE OF u$/); assert.match(q, /u.active = TRUE/); assert.match(q, /approval_status = 'approved'/); assert.match(q, /COALESCE\(o.active, TRUE\) = TRUE/);
      const t = usable(params[0]), user = t && h.users.find(u => u.id === t.user_id);
      return { rows: user && eligible(user) ? [{ id: user.id }] : [] };
    }
    if (q.startsWith('SELECT pr.id')) { assert.match(q, /FOR UPDATE OF pr$/); const t = usable(params[0]); return { rows: t && t.user_id === params[1] ? [{ id: t.id, user_id: t.user_id }] : [] }; }
    if (q.startsWith('UPDATE users SET password_hash')) { h.users.find(u => u.id === params[1]).value = params[0]; return { rows: [] }; }
    if (q.startsWith('DELETE FROM sessions')) { h.sessions = h.sessions.filter(s => s.user_id !== params[0]); return { rows: [] }; }
    throw new Error('Unexpected SQL in fake adapter');
  }
  h.db = {
    many: async (sql, params) => {
      h.calls.push({ sql, params: copy(params) });
      assert.match(sql, /LOWER\(TRIM\(u.email\)\) = \$1/); assert.match(sql, /u.active = TRUE/); assert.match(sql, /approval_status = 'approved'/); assert.match(sql, /COALESCE\(o.active, TRUE\) = TRUE/);
      assert.ok(!/LIMIT 1|password_hash/.test(sql));
      return h.users.filter(u => u.email.trim().toLowerCase() === params[0] && eligible(u)).map(u => ({ ...u }));
    },
    query,
    transaction: async fn => {
      const previous = gate; let release; gate = new Promise(resolve => { release = resolve; }); await previous;
      const snapshot = copy({ users: h.users, tokens: h.tokens, sessions: h.sessions });
      try { return await fn({ query }); } catch (e) { Object.assign(h, snapshot); throw e; } finally { release(); }
    },
  };
  h.request = createPasswordResetLinkHandler({ db: h.db, now: () => time,
    randomBytes: size => Buffer.alloc(size, sequence++), schedule: job => h.jobs.push(job), publicAppUrl: () => 'https://preview.example.invalid/',
    sendPasswordResetLink: async mail => { if (h.mailFail) throw new Error('FAKE_PRIVATE_SMTP_DETAIL'); h.mail.push(mail); },
    logEmailEvent: async event => h.logs.push(event), reportFailure: () => { h.failures++; } });
  h.complete = createCompletePasswordResetHandler({ db: h.db, hashPassword: async () => { h.hashCalls++; return 'FAKE_NEW_DERIVED_VALUE'; } });
  h.flush = async () => { while (h.jobs.length) await h.jobs.shift()(); };
  h.advance = ms => { time += ms; };
  return h;
}
function response() { return { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; return this; } }; }
function request(h, email) { if (arguments.length < 2) email = 'sample@example.invalid'; const r = response(); h.request({ body: { email }, headers: { host: 'untrusted.example.invalid' } }, r); return r; }
function token(mail, index = 0) { return new URLSearchParams(new URL(mail.accounts[index].resetUrl).hash.split('?')[1]).get('token'); }
async function complete(h, value, password = 'FAKE_NEW_INPUT_ONLY') { const r = response(); await h.complete({ body: { token: value, password } }, r, e => h.errors.push(e)); return r; }

test('email-only request responds before DB or SMTP and mentions reset link and Junk Mail', async () => {
  const h = harness(), r = request(h, ' SAMPLE@EXAMPLE.INVALID ');
  assert.deepEqual(r.body, { success: true, message: REQUEST_MESSAGE }); assert.match(r.body.message, /reset link/); assert.match(r.body.message, /Junk Mail\/Spam/);
  assert.equal(h.calls.length, 0); assert.equal(h.mail.length, 0); await h.flush(); assert.equal(h.mail[0].to, 'sample@example.invalid');
});
test('one email includes separate links and organization/username reminders for every matching account', async () => {
  const h = harness(); request(h); await h.flush(); assert.equal(h.mail.length, 1); const m = h.mail[0]; assert.equal(m.accounts.length, 2);
  assert.deepEqual(m.accounts.map(a => [a.organizationName, a.username]), [['Example Hotel', 'sample_admin'], ['Example Office', 'sample_inspector']]);
  assert.notEqual(token(m, 0), token(m, 1)); assert.equal(m.expiresInMinutes, 30);
  for (let i = 0; i < 2; i++) { assert.equal(h.tokens[i].token_hash, digest(token(m, i))); assert.notEqual(h.tokens[i].token_hash, token(m, i)); }
  assert.deepEqual(h.sessions, [{ user_id: 1 }, { user_id: 2 }, { user_id: 3 }]); assert.equal(h.users[0].value, 'UNCHANGED_FAKE_VALUE');
});
test('known and unknown email return the identical response with no account details', async () => {
  const a = harness(), b = harness(); const x = request(a), y = request(b, 'missing@example.invalid'); assert.equal(x.statusCode, y.statusCode); assert.deepEqual(x.body, y.body);
  await Promise.all([a.flush(), b.flush()]); assert.equal(b.mail.length, 0); assert.equal(b.tokens.length, 0); assert.ok(!JSON.stringify(x.body).includes('sample_admin'));
});
for (const email of [undefined, null, {}, '', 'not-email', 'x@@example.invalid', 'a b@example.invalid', 'x'.repeat(321) + '@example.invalid']) test('invalid email is rejected before scheduling: ' + typeof email, () => { const h = harness(), r = request(h, email); assert.equal(r.statusCode, 400); assert.equal(h.jobs.length, 0); });
for (const condition of ['active', 'approval', 'organizationActive']) test('ineligible accounts receive no link: ' + condition, async () => { const h = harness(); h.users[0][condition] = condition === 'approval' ? 'pending' : false; request(h); await h.flush(); assert.equal(h.mail[0].accounts.length, 1); assert.equal(h.mail[0].accounts[0].username, 'sample_inspector'); });
test('platform account email explains that an organization name is not required', async () => { const h = harness(); h.users = [{ ...h.users[0], organizationId: null, organizationName: null, role: 'platform_admin' }]; request(h); await h.flush(); assert.match(h.mail[0].accounts[0].organizationName, /Not required/); });
test('five requests per normalized email are queued, later requests keep the generic response', async () => { const h = harness(); for (let i = 0; i < 6; i++) assert.equal(request(h, i % 2 ? 'SAMPLE@EXAMPLE.INVALID' : 'sample@example.invalid').body.message, REQUEST_MESSAGE); assert.equal(h.jobs.length, 5); await h.flush(); h.advance(15 * 60 * 1000); request(h); assert.equal(h.jobs.length, 1); });
test('scheduled work is bounded even for many different email addresses', () => { const h = harness(); for (let i = 0; i < 70; i++) request(h, `sample${i}@example.invalid`); assert.equal(h.jobs.length, 64); });
test('SMTP failure invalidates only newly created links and never discloses raw errors', async () => { const h = harness(); h.mailFail = true; const r = request(h); await h.flush(); assert.equal(r.statusCode, 200); assert.equal(r.body.message, REQUEST_MESSAGE); assert.ok(h.tokens.every(t => t.used)); assert.equal(h.failures, 1); assert.equal(h.logs.length, 2); assert.ok(h.logs.every(x => x.status === 'failed')); assert.ok(!JSON.stringify(h.logs).includes('FAKE_PRIVATE_SMTP_DETAIL')); });
test('resend invalidates previous links and leaves other recipients untouched', async () => { const h = harness(); request(h); await h.flush(); const old = token(h.mail[0]); h.tokens.push({ id: 999, user_id: 3, token_hash: 'FAKE_OTHER_RECORD', expires_at: new Date(Date.UTC(2027, 0, 1)).toISOString(), used: false }); request(h); await h.flush(); assert.equal((await complete(h, old)).statusCode, 400); assert.equal(h.tokens.find(t => t.id === 999).used, false); });
test('trusted reset URL ignores request Host and preserves the frontend hash route', async () => { const h = harness(); request(h); await h.flush(); const u = new URL(h.mail[0].accounts[0].resetUrl); assert.equal(u.origin, 'https://preview.example.invalid'); assert.ok(u.hash.startsWith('#reset-password?token=')); });
test('unsafe public URL schemes and embedded credentials are rejected; loopback HTTP is supported', () => { for (const url of ['javascript:alert(1)', 'http://example.invalid', 'https://user:pass@example.invalid']) assert.throws(() => resetLink('FAKE', url)); assert.equal(new URL(resetLink('FAKE', 'http://localhost:5191/?old=1#old')).search, ''); });
test('valid link changes only its account, invalidates its links, and revokes only its sessions', async () => { const h = harness(); request(h); await h.flush(); const first = token(h.mail[0]); const other = copy(h.users[1]); const r = await complete(h, first); assert.equal(r.statusCode, 200); assert.equal(h.users[0].value, 'FAKE_NEW_DERIVED_VALUE'); assert.deepEqual(h.users[1], other); assert.deepEqual(h.sessions, [{ user_id: 2 }, { user_id: 3 }]); assert.equal(h.tokens[0].used, true); assert.equal(h.tokens[1].used, false); assert.equal((await complete(h, first)).statusCode, 400); assert.equal(h.hashCalls, 1); });
test('expired, inactive and unapproved accounts cannot consume links', async () => { for (const change of [h => h.advance(31 * 60 * 1000), h => { h.users[0].active = false; }, h => { h.users[0].approval = 'pending'; }, h => { h.users[0].organizationActive = false; }]) { const h = harness(); request(h); await h.flush(); const t = token(h.mail[0]); change(h); assert.equal((await complete(h, t)).statusCode, 400); assert.equal(h.hashCalls, 0); } });
test('concurrent use of one link has only one successful completion', async () => { const h = harness(); request(h); await h.flush(); const t = token(h.mail[0]); const r = await Promise.all([complete(h, t), complete(h, t)]); assert.deepEqual(r.map(x => x.statusCode).sort(), [200, 400]); assert.equal(h.hashCalls, 1); });
test('completion locks the user before locking the token row', async () => { const h = harness(); request(h); await h.flush(); h.calls = []; await complete(h, token(h.mail[0])); assert.match(h.calls[0].sql, /FOR NO KEY UPDATE OF u$/); assert.match(h.calls[1].sql, /FOR UPDATE OF pr$/); });
test('transaction failure rolls back fake password/session/token changes and sanitizes errors', async () => { const h = harness(); request(h); await h.flush(); const snapshot = copy({ users: h.users, tokens: h.tokens, sessions: h.sessions }); h.fail = 'DELETE FROM sessions'; await complete(h, token(h.mail[0])); assert.deepEqual({ users: h.users, tokens: h.tokens, sessions: h.sessions }, snapshot); assert.equal(h.errors.length, 1); assert.equal(h.errors[0].message, 'Password could not be reset'); });
test('missing, malformed, short or unknown completion input causes no password mutation', async () => { const h = harness(); for (const t of [null, {}, '', 'unknown-fake-value']) assert.equal((await complete(h, t)).statusCode, 400); assert.equal((await complete(h, 'fake', '123')).statusCode, 400); assert.equal(h.hashCalls, 0); });
test('reset email template escapes account fields and contains all reminders and one-use expiry', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/emailService.js'), 'utf8'); const m = { exports: {} };
  vm.runInNewContext(source, { module: m, exports: m.exports, require: name => { assert.equal(name, 'nodemailer'); return { createTransport() { throw Error('SMTP forbidden in tests'); } }; }, process: { env: new Proxy({}, { get() { throw Error('Real environment access forbidden'); } }) } });
  const mail = m.exports.buildPasswordResetLinkEmail({ to: 'sample@example.invalid', accounts: [{ organizationName: '<Example & Hotel>', username: 'sample"user', resetUrl: 'https://preview.example.invalid/#reset-password?token=FAKE_ONLY' }] });
  assert.match(mail.text, /Organization Name: <Example & Hotel>/); assert.match(mail.text, /Username: sample"user/); assert.match(mail.html, /&lt;Example &amp; Hotel&gt;/); assert.match(mail.html, /sample&quot;user/); assert.ok(!mail.html.includes('<Example')); assert.match(mail.html, /Reset Password<\/a>/); assert.match(mail.text, /30 minutes/); assert.match(mail.text, /only once/);
});
test('route wiring keeps legacy code endpoints and mounts the email-only link/atomic completion handlers', () => {
  const file = path.join(__dirname, '../routes/auth.js'), m = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module: m, exports: m.exports, console, require: name => {
    if (name === 'express') return require('express'); if (name === 'crypto') return crypto;
    if (name === 'bcryptjs') return { hash: async () => 'FAKE_DERIVED' };
    if (name === '../db') return { many: async () => [], transaction: async fn => fn({ query: async () => ({ rows: [] }) }) };
    if (name === '../middleware/auth') return { authRequired() {} };
    if (name === '../services/emailService') return { sendPasswordResetCode() {}, sendPasswordResetLink() {}, sendUserRegistrationRequestEmail() {}, sendWelcomeEmail() {} };
    if (name === '../services/emailLogService') return { logEmailEvent() {} };
    if (name === '../services/passwordResetService') return require('../services/passwordResetService');
    throw Error('Unexpected dependency');
  } });
  const paths = m.exports.stack.filter(x => x.route).map(x => x.route.path);
  for (const p of ['/password-reset/request-link', '/password-reset/request-code', '/password-reset/verify-code', '/password-reset/complete']) assert.ok(paths.includes(p));
  assert.ok(!require.cache[require.resolve('../db')]);
});
