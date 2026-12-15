import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const app = 'https://skal18.github.io/restaurant-app/';
const script = readFileSync(new URL('../auth.js', import.meta.url), 'utf8');
const user = { id: 'invited', email: 'invited@example.test' };
const session = { user, access_token: 'new-test-access', refresh_token: 'new-test-refresh' };
const authHash = (type) => '#type=' + type + '&access_token=test-access&refresh_token=test-refresh';

async function setup(suffix = '', { signedIn = false, linkUser = user, expired = false, updateError } = {}) {
  class Element {
    constructor() {
      this.events = new Map();
      this.elements = Object.fromEntries(['email', 'password', 'confirmation'].map((name) => [name, { value: '', focus() {} }]));
      this.classList = { add() {}, remove() {} };
    }
    addEventListener(event, listener) { this.events.set(event, listener); }
    emit(event) { return this.events.get(event)?.({ preventDefault() {} }); }
    reset() { Object.values(this.elements).forEach((field) => { field.value = ''; }); }
    showModal() { this.open = true; }
    close() { this.open = false; this.emit('close'); }
    focus() {}
  }

  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const calls = [];
  let listener;
  const mainAuth = {
    onAuthStateChange(callback) {
      listener = callback;
      listener('INITIAL_SESSION', signedIn ? { user: { id: 'previous' } } : null);
    },
    async signInWithPassword({ email, password }) {
      calls.push(['login', email, password]);
      listener('SIGNED_IN', session);
      return {};
    },
    async resetPasswordForEmail(email, { redirectTo }) { calls.push(['reset', email, redirectTo]); return {}; },
    async setSession({ access_token, refresh_token }) {
      calls.push(['session', access_token, refresh_token]);
      listener('SIGNED_IN', session);
      return {};
    },
  };
  const linkAuth = {
    async getUser(token) {
      calls.push(['verify', token]);
      return expired ? { error: { status: 401 } } : { data: { user: linkUser } };
    },
    async refreshSession({ refresh_token }) {
      calls.push(['refresh', refresh_token]);
      return { data: { session } };
    },
    async updateUser({ password }) { calls.push(['save', password]); return { error: updateError }; },
    async getSession() { return { data: { session } }; },
  };
  const window = {
    location: { href: app + suffix },
    history: { replaceState(_state, _title, url) { window.location.href = url.href; } },
    restaurantSupabaseReady: Promise.resolve({ auth: mainAuth }),
    createRestaurantPasswordAuth: () => linkAuth,
    dispatchEvent() {},
  };
  const failIfLogged = () => assert.fail('Auth must not write to the console');
  runInNewContext(script, { window, document: { getElementById: get }, URL, URLSearchParams,
    CustomEvent: class {}, console: { log: failIfLogged, warn: failIfLogged, error: failIfLogged } });
  await new Promise(setImmediate);
  const save = (password, confirmation = password) => {
    const form = get('password-form');
    form.elements.password.value = password;
    form.elements.confirmation.value = confirmation;
    return form.emit('submit');
  };
  return { get, calls, save, window };
}

test('existing password login still works', async () => {
  const { get, calls } = await setup();
  get('login-button').emit('click');
  get('login-form').elements.email.value = ' member@example.test ';
  get('login-form').elements.password.value = 'example-password';
  await get('login-form').emit('submit');
  assert.deepEqual(calls, [['login', 'member@example.test', 'example-password']]);
  assert.equal(get('auth-status').textContent, 'ログイン中');
  assert.equal(get('login-dialog').open, false);
});

test('reset request returns to the app root', async () => {
  const { get, calls } = await setup('index.html?keep=yes');
  get('login-button').emit('click');
  get('login-form').elements.email.value = ' member@example.test ';
  get('forgot-password').emit('click');
  await get('reset-request-form').emit('submit');
  assert.equal(get('reset-request-dialog').open, true);
  assert.deepEqual(calls, [['reset', 'member@example.test', app]]);
  assert.match(get('reset-request-status').textContent, /メールが届きます/);
});

for (const [type, title] of [['invite', '初回パスワードの設定'], ['recovery', 'パスワード再設定']]) {
  test(`${type} uses the common form and activates the session after saving`, async () => {
    const { get, calls, save, window } = await setup(authHash(type) + '&shared-tabelog=keep');
    assert.equal(window.location.href, app + '#shared-tabelog=keep');
    assert.equal(get('password-title').textContent, title);
    assert.equal(get('password-account').textContent, user.email);
    assert.deepEqual(calls, [['verify', 'test-access'], ['refresh', 'test-refresh']]);
    await save('short');
    assert.match(get('password-error').textContent, /8文字/);
    await save('example-password', 'different-password');
    assert.match(get('password-error').textContent, /一致しません/);
    await save('example-password');
    assert.deepEqual(calls.slice(2), [['save', 'example-password'], ['session', 'new-test-access', 'new-test-refresh']]);
    assert.equal(get('password-dialog').open, false);
  });
}

test('expired link, missing tokens and mismatched accounts preserve the existing session', async () => {
  for (const [suffix, options] of [
    ['#error_code=otp_expired&error_description=do-not-display', {}],
    ['#type=invite&access_token=missing-refresh', {}],
    [authHash('invite'), { expired: true }],
    [authHash('recovery'), { linkUser: { id: 'different' } }],
  ]) {
    const { get, calls, window } = await setup(suffix, { ...options, signedIn: true });
    assert.equal(window.location.href, app);
    assert.match(get('auth-error').textContent, /期限切れ/);
    assert.doesNotMatch(get('auth-error').textContent, /do-not-display/);
    assert.equal(get('auth-status').textContent, 'ログイン中');
    assert.equal(get('password-dialog').open, undefined);
    assert.ok(calls.every(([type]) => ['verify', 'refresh'].includes(type)));
  }
});

test('a failed password save leaves the form open and the main session untouched', async () => {
  const { get, calls, save } = await setup(authHash('recovery'), { updateError: { code: 'weak_password' } });
  await save('example-password');
  assert.match(get('password-error').textContent, /より強い/);
  assert.equal(get('password-dialog').open, true);
  assert.equal(get('password-form').elements.password.value, '');
  assert.ok(calls.every(([type]) => type !== 'session'));
});
