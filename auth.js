(() => {
  const status = document.getElementById('auth-status');
  const authError = document.getElementById('auth-error');
  const loginButton = document.getElementById('login-button');
  const logoutButton = document.getElementById('logout-button');
  const dialog = document.getElementById('login-dialog');
  const form = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');
  const submit = document.getElementById('submit-login');
  const cancel = document.getElementById('cancel-login');
  let auth;
  let loginPending = false;

  function displaySession(session) {
    const signedIn = Boolean(session?.user);
    const email = session?.user?.email;
    status.textContent = signedIn ? (email ? 'ログイン中 · ' + email : 'ログイン中') : '未ログイン';
    loginButton.disabled = false;
    loginButton.hidden = signedIn;
    logoutButton.hidden = !signedIn;
    window.dispatchEvent(new CustomEvent('restaurant-auth-change', { detail: session?.user?.id ?? null }));
    if (signedIn && dialog.open) {
      dialog.close();
      logoutButton.focus();
    }
  }

  loginButton.addEventListener('click', () => {
    form.reset();
    loginError.textContent = '';
    authError.textContent = '';
    dialog.showModal();
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (loginPending) event.preventDefault();
  });
  dialog.addEventListener('close', () => form.reset());

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!auth || loginPending) return;
    loginPending = true;
    submit.disabled = true;
    cancel.disabled = true;
    loginError.textContent = '';
    const passwordInput = form.elements.password;
    try {
      const { error } = await auth.signInWithPassword({
        email: form.elements.email.value.trim(),
        password: passwordInput.value,
      });
      if (error) {
        loginError.textContent = error.code === 'invalid_credentials'
          ? 'メールアドレスまたはパスワードが正しくありません。'
          : 'ログインできませんでした。アカウントの状態を確認して、もう一度お試しください。';
      }
    } catch {
      loginError.textContent = 'ログインできませんでした。通信環境を確認して、もう一度お試しください。';
    } finally {
      passwordInput.value = '';
      loginPending = false;
      submit.disabled = false;
      cancel.disabled = false;
      if (dialog.open) passwordInput.focus();
    }
  });

  logoutButton.addEventListener('click', async () => {
    logoutButton.disabled = true;
    authError.textContent = '';
    try {
      const { error } = await auth.signOut({ scope: 'local' });
      if (error) throw error;
      if (!loginButton.hidden) loginButton.focus();
    } catch {
      authError.textContent = 'ログアウトできませんでした。通信環境を確認して、もう一度お試しください。';
    } finally {
      logoutButton.disabled = false;
    }
  });

  window.restaurantSupabaseReady.then((client) => {
    if (!client) {
      status.textContent = '未ログイン';
      authError.textContent = 'ログイン機能を読み込めませんでした。通信環境を確認して、ページを再読み込みしてください。';
      return;
    }
    auth = client.auth;
    auth.onAuthStateChange((_event, session) => displaySession(session));
  });
})();
