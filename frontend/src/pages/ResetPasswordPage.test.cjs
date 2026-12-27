// React event/state tests with fake APIs and a fake window. No server, mail or DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { REQUEST_MESSAGE } = require('../../../backend/services/passwordResetService');
function compile(filename) {
  return ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
}
function harness(hash = '#reset-password') {
  const h = { calls: [], completed: [], alerts: [], timers: [], cells: [], cursor: 0, requestError: null, completeError: null, wait: null };
  const React = {
    createElement(type, props, ...children) { return { type, props: { ...props, children } }; },
    useMemo(fn) { const i = h.cursor++; if (!h.cells[i]) h.cells[i] = { value: fn() }; return h.cells[i].value; },
    useState(initial) { const i = h.cursor++; if (!h.cells[i]) h.cells[i] = { value: initial }; return [h.cells[i].value, value => { h.cells[i].value = typeof value === 'function' ? value(h.cells[i].value) : value; }]; },
  };
  h.window = { location: { hash }, alert: text => h.alerts.push(text), setTimeout(fn, delay) { h.timers.push({ fn, delay }); return h.timers.length; } };
  const api = {
    requestPasswordResetLink: async email => { h.calls.push(email); if (h.wait) await h.wait; if (h.requestError) throw h.requestError; return { success: true, message: REQUEST_MESSAGE }; },
    completePasswordReset: async (token, password) => { h.completed.push({ token, password }); if (h.completeError) throw h.completeError; return { success: true }; },
  };
  const m = { exports: {} };
  vm.runInNewContext(compile(path.join(__dirname, 'ResetPasswordPage.tsx')), { module: m, exports: m.exports, window: h.window, URLSearchParams, Error,
    require(name) {
      if (name === 'react') return { __esModule: true, default: React, ...React };
      if (name === '../services/authService') return api;
      if (name === '../styles/appStyles') return { styles: new Proxy({}, { get: () => ({}) }) };
      if (name === '../components/PasswordInput') return { __esModule: true, default: function PasswordInput() {} };
      throw Error('Unexpected UI dependency');
    },
  });
  h.render = () => { h.cursor = 0; h.tree = m.exports.default(); return h.tree; };
  h.nodes = predicate => { const found = []; function visit(n) { if (Array.isArray(n)) return n.forEach(visit); if (!n || typeof n !== 'object') return; if (predicate(n)) found.push(n); visit(n.props?.children); } visit(h.tree); return found; };
  h.input = (id, value) => { const n = h.nodes(n => n.props?.id === id)[0]; assert.ok(n, 'Expected input'); n.props.onChange({ target: { value } }); h.render(); };
  h.submit = () => h.nodes(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  h.render(); return h;
}
function text(node) { if (Array.isArray(node)) return node.map(text).join(''); if (typeof node === 'string') return node; return node && typeof node === 'object' ? text(node.props?.children) : ''; }

test('request screen has only a linked email field and keeps Send Reset Code text', () => {
  const h = harness(), inputs = h.nodes(n => n.type === 'input'); assert.equal(inputs.length, 1); assert.equal(inputs[0].props.type, 'email'); assert.equal(inputs[0].props.id, 'reset-email'); assert.equal(h.nodes(n => n.type === 'label')[0].props.htmlFor, 'reset-email'); assert.match(text(h.tree), /Send Reset Code/); assert.ok(!/Username|6-Digit Code|Verify Code/.test(text(h.tree)));
});
test('submit sends just normalized email and shows a reset-link/Junk Mail pop-up', async () => {
  const h = harness(); h.input('reset-email', ' SAMPLE@EXAMPLE.INVALID '); await h.submit(); h.render(); assert.deepEqual(h.calls, ['sample@example.invalid']); assert.equal(h.alerts.length, 1); assert.match(h.alerts[0], /reset link/); assert.match(h.alerts[0], /Junk Mail\/Spam/); assert.equal(h.nodes(n => n.props?.role === 'status').length, 1); assert.ok(!/Username|6-Digit Code/.test(text(h.tree)));
});
for (const email of ['', 'invalid', 'sample@invalid', 'sample@@example.invalid']) test('invalid email does not send or show a success pop-up: ' + email, async () => { const h = harness(); h.input('reset-email', email); await h.submit(); h.render(); assert.equal(h.calls.length, 0); assert.equal(h.alerts.length, 0); assert.equal(h.nodes(n => n.props?.role === 'alert').length, 1); });
test('request failure shows an error without claiming that a link was sent', async () => { const h = harness(); h.requestError = new Error('FAKE_REQUEST_FAILED'); h.input('reset-email', 'sample@example.invalid'); await h.submit(); h.render(); assert.equal(h.alerts.length, 0); assert.match(text(h.tree), /FAKE_REQUEST_FAILED/); assert.equal(h.nodes(n => n.props?.role === 'status').length, 0); });
test('pending request disables the submit control and ignores a duplicate submit', async () => { const h = harness(); let finish; h.wait = new Promise(r => { finish = r; }); h.input('reset-email', 'sample@example.invalid'); const pending = h.submit(); h.render(); assert.equal(h.nodes(n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true); assert.match(text(h.tree), /Sending/); await h.submit(); assert.equal(h.calls.length, 1); finish(); await pending; h.render(); assert.equal(h.nodes(n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, false); });
test('email link opens the new-password form directly without username, email or code input', () => { const h = harness('#reset-password?token=FAKE_LINK_VALUE'); assert.equal(h.nodes(n => n.props?.id === 'reset-email').length, 0); assert.equal(h.nodes(n => n.props?.id === 'reset-new-password').length, 1); assert.equal(h.nodes(n => n.props?.id === 'reset-confirm-password').length, 1); assert.match(text(h.tree), /Set New Password/); assert.ok(!/Username|6-Digit Code/.test(text(h.tree))); });
test('matching new-password fields complete the link flow and return to login', async () => { const h = harness('#reset-password?token=FAKE_LINK_VALUE'); h.input('reset-new-password', 'FAKE_NEW_INPUT_ONLY'); h.input('reset-confirm-password', 'FAKE_NEW_INPUT_ONLY'); await h.submit(); h.render(); assert.equal(h.completed.length, 1); assert.equal(h.completed[0].token, 'FAKE_LINK_VALUE'); assert.equal(h.completed[0].password, 'FAKE_NEW_INPUT_ONLY'); assert.equal(h.timers.length, 1); h.timers[0].fn(); assert.equal(h.window.location.hash, 'login'); });
for (const values of [['short', 'short'], ['FAKE_NEW_INPUT_ONLY', 'DIFFERENT_FAKE_VALUE']]) test('invalid new-password confirmation never calls completion', async () => { const h = harness('#reset-password?token=FAKE_LINK_VALUE'); h.input('reset-new-password', values[0]); h.input('reset-confirm-password', values[1]); await h.submit(); h.render(); assert.equal(h.completed.length, 0); assert.equal(h.timers.length, 0); assert.equal(h.nodes(n => n.props?.role === 'alert').length, 1); });
test('expired-link API error remains visible and does not navigate', async () => { const h = harness('#reset-password?token=FAKE_LINK_VALUE'); h.completeError = new Error('Reset link is invalid or expired'); h.input('reset-new-password', 'FAKE_NEW_INPUT_ONLY'); h.input('reset-confirm-password', 'FAKE_NEW_INPUT_ONLY'); await h.submit(); h.render(); assert.match(text(h.tree), /invalid or expired/); assert.equal(h.timers.length, 0); });
test('auth service email-only helper sends only email to the new link endpoint', async () => { const file = path.join(__dirname, '../services/authService.ts'), m = { exports: {} }, calls = []; vm.runInNewContext(compile(file), { module: m, exports: m.exports, require(name) { assert.equal(name, './api'); return { apiPost: async (url, body) => { calls.push({ url, body }); return { success: true }; } }; } }); await m.exports.requestPasswordResetLink('sample@example.invalid'); assert.equal(calls.length, 1); assert.equal(calls[0].url, '/auth/password-reset/request-link'); assert.deepEqual(Object.keys(calls[0].body), ['email']); assert.equal(calls[0].body.email, 'sample@example.invalid'); });
