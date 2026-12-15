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
  const profileButton = document.getElementById('profile-button');
  const profileDialog = document.getElementById('profile-dialog');
  const profileForm = document.getElementById('profile-form');
  const profileName = document.getElementById('profile-name');
  const profileStatus = document.getElementById('profile-status');
  const profileSubmit = document.getElementById('save-profile');
  const profileClose = document.getElementById('close-profile');
  const forgotPassword = document.getElementById('forgot-password');
  const resetDialog = document.getElementById('reset-request-dialog');
  const resetForm = document.getElementById('reset-request-form');
  const resetStatus = document.getElementById('reset-request-status');
  const resetSubmit = document.getElementById('send-reset-request');
  const resetClose = document.getElementById('close-reset-request');
  const passwordDialog = document.getElementById('password-dialog');
  const passwordForm = document.getElementById('password-form');
  const passwordError = document.getElementById('password-error');
  const passwordSubmit = document.getElementById('save-password');
  const passwordCancel = document.getElementById('cancel-password');
  const authNotice = document.getElementById('auth-notice');
  let auth;
  let passwordAuth;
  const callback = takePasswordCallback();
  const expiredLink = 'リンクが期限切れ、使用済み、または無効です。「パスワードを忘れた方」から新しいリンクを送信してください。';
  let loginPending = false;
  let activeUser = null;
  let profileRequest = 0;
  let profileSaving = false;

  function takePasswordCallback() {
    const url = new URL(window.location.href);
    const hash = new URLSearchParams(url.hash.slice(1));
    const type = hash.get('type') ?? url.searchParams.get('type');
    const hasCallback = ['invite', 'recovery'].includes(type)
      || ['access_token', 'refresh_token', 'error_code', 'error_description'].some(
        (key) => hash.has(key) || url.searchParams.has(key));
    if (!hasCallback) return null;

    const accessToken = hash.get('access_token');
    const refreshToken = hash.get('refresh_token');
    const valid = ['invite', 'recovery'].includes(hash.get('type')) && accessToken && refreshToken
      && ![hash, url.searchParams].some((params) => params.has('error') || params.has('error_code'));
    for (const key of ['access_token', 'refresh_token', 'provider_token', 'provider_refresh_token',
      'expires_at', 'expires_in', 'token_type', 'token', 'token_hash', 'type', 'code',
      'error', 'error_code', 'error_description']) {
      hash.delete(key);
      url.searchParams.delete(key);
    }
    url.hash = hash.toString();
    window.history.replaceState(window.history.state, '', url);
    return { type, tokens: valid ? { access_token: accessToken, refresh_token: refreshToken } : null };
  }

  async function openPasswordForm(link) {
    if (!link.tokens) {
      authError.textContent = expiredLink;
      return;
    }
    const { access_token, refresh_token } = link.tokens;
    link.tokens = null;
    try {
      const linkAuth = window.createRestaurantPasswordAuth();
      const { data: identity, error: identityError } = await linkAuth.getUser(access_token);
      if (identityError) throw identityError;
      const { data, error } = await linkAuth.refreshSession({ refresh_token });
      if (error) throw error;
      if (!identity.user || data.session?.user?.id !== identity.user.id) throw new Error();

      passwordAuth = linkAuth;
      passwordForm.reset();
      passwordError.textContent = '';
      document.getElementById('password-title').textContent = link.type === 'invite' ? '初回パスワードの設定' : 'パスワード再設定';
      document.getElementById('password-account').textContent = identity.user.email ?? '';
      if (dialog.open) dialog.close();
      if (resetDialog.open) resetDialog.close();
      passwordDialog.showModal();
    } catch (error) {
      authError.textContent = error?.name === 'AuthRetryableFetchError'
        ? '認証を確認できませんでした。通信環境を確認し、メールのリンクを開き直してください。'
        : expiredLink;
    }
  }

  function displaySession(session) {
    const nextUser = session?.user?.id ?? null;
    if (activeUser !== nextUser) {
      activeUser = nextUser;
      profileRequest++;
      profileSaving = false;
      if (profileDialog.open) profileDialog.close();
    }
    const signedIn = Boolean(activeUser);
    status.textContent = signedIn ? 'ログイン中' : '未ログイン';
    loginButton.disabled = false;
    loginButton.hidden = signedIn;
    logoutButton.hidden = !signedIn;
    profileButton.hidden = !signedIn;
    window.dispatchEvent(new CustomEvent('restaurant-auth-change', { detail: activeUser }));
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

  forgotPassword.addEventListener('click', () => {
    if (!auth || loginPending) return;
    resetForm.reset();
    resetForm.elements.email.value = form.elements.email.value.trim();
    resetStatus.textContent = '';
    resetStatus.classList.remove('error');
    dialog.close();
    resetDialog.showModal();
  });
  resetClose.addEventListener('click', () => resetDialog.close());
  resetDialog.addEventListener('cancel', (event) => {
    if (resetSubmit.disabled) event.preventDefault();
  });
  resetDialog.addEventListener('close', () => {
    resetForm.reset();
    if (!loginButton.hidden) loginButton.focus();
  });
  resetForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!auth || resetSubmit.disabled) return;
    resetClose.disabled = resetSubmit.disabled = true;
    resetStatus.classList.remove('error');
    resetStatus.textContent = '送信中…';
    try {
      const { error } = await auth.resetPasswordForEmail(resetForm.elements.email.value.trim(), {
        redirectTo: new URL('./', window.location.href).href,
      });
      if (error && error.code !== 'user_not_found') throw error;
      resetStatus.textContent = 'このメールアドレスで再設定できる場合は、メールが届きます。';
    } catch (error) {
      resetStatus.classList.add('error');
      resetStatus.textContent = error?.status === 429
        ? '送信回数の上限に達しました。時間をおいてお試しください。'
        : '再設定メールを送信できませんでした。時間をおいてお試しください。';
    } finally {
      resetClose.disabled = resetSubmit.disabled = false;
    }
  });

  passwordCancel.addEventListener('click', () => passwordDialog.close());
  passwordDialog.addEventListener('cancel', (event) => {
    if (passwordSubmit.disabled) event.preventDefault();
  });
  passwordDialog.addEventListener('close', () => {
    passwordAuth = null;
    passwordForm.reset();
    document.getElementById('password-account').textContent = '';
  });
  passwordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!passwordAuth || passwordSubmit.disabled) return;
    const password = passwordForm.elements.password.value;
    if (Array.from(password).length < 8 || password !== passwordForm.elements.confirmation.value) {
      passwordError.textContent = Array.from(password).length < 8
        ? 'パスワードは8文字以上で入力してください。'
        : '確認用パスワードが一致しません。';
      return;
    }
    passwordCancel.disabled = passwordSubmit.disabled = true;
    passwordError.textContent = '';
    try {
      const { error } = await passwordAuth.updateUser({ password });
      if (error) throw error;
      authNotice.hidden = false;
      authNotice.textContent = 'パスワードを設定しました。設定したパスワードでログインできます。';
      try {
        const { data } = await passwordAuth.getSession();
        const session = data.session;
        if (session) {
          const { error: signInError } = await auth.setSession({
            access_token: session.access_token, refresh_token: session.refresh_token,
          });
          if (!signInError) authNotice.textContent = 'パスワードを設定しました。';
        }
      } catch {
        // The password was saved even if establishing the normal session fails.
      }
      passwordDialog.close();
      (loginButton.hidden ? logoutButton : loginButton).focus();
    } catch (error) {
      if (['session_not_found', 'refresh_token_not_found', 'refresh_token_already_used', 'bad_jwt'].includes(error?.code)
          || error?.status === 401 || error?.name === 'AuthSessionMissingError') {
        passwordDialog.close();
        authError.textContent = expiredLink;
      } else {
        passwordError.textContent = error?.code === 'same_password' ? '現在とは異なるパスワードを入力してください。'
          : error?.code === 'weak_password' ? '別の、より強いパスワードを入力してください。'
          : 'パスワードを保存できませんでした。時間をおいてお試しください。';
      }
    } finally {
      passwordForm.reset();
      passwordCancel.disabled = passwordSubmit.disabled = false;
    }
  });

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

  function showProfileStatus(message, error = false) {
    profileStatus.textContent = message;
    profileStatus.classList.toggle('error', error);
  }

  function profileFailure(error) {
    return error?.code === '42P01' || error?.code === 'PGRST205'
      ? 'プロフィール機能の設定が必要です。管理者に確認してください。'
      : '表示名を読み込み、または保存できませんでした。もう一度お試しください。';
  }

  profileButton.addEventListener('click', async () => {
    if (!activeUser || profileDialog.open) return;
    const request = ++profileRequest;
    profileForm.reset();
    profileName.disabled = profileSubmit.disabled = true;
    profileClose.disabled = false;
    showProfileStatus('表示名を読み込み中…');
    profileDialog.showModal();
    try {
      const name = await window.restaurantStore.profileName(activeUser);
      if (request !== profileRequest || !profileDialog.open) return;
      profileName.value = name;
      profileName.disabled = profileSubmit.disabled = false;
      showProfileStatus('');
      profileName.focus();
    } catch (error) {
      if (request === profileRequest && profileDialog.open) showProfileStatus(profileFailure(error), true);
    }
  });
  profileClose.addEventListener('click', () => profileDialog.close());
  profileDialog.addEventListener('cancel', (event) => { if (profileSaving) event.preventDefault(); });
  profileDialog.addEventListener('close', () => {
    if (!profileDialog.open) profileForm.reset();
  });
  profileForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!activeUser || profileSubmit.disabled || profileSaving) return;
    const name = profileName.value.trim();
    if (!name || name.length > 40 || /[@＠\u0000-\u001f\u007f]/.test(name)) {
      showProfileStatus('表示名はメールアドレスを含めず、40文字以内で入力してください。', true);
      profileName.focus();
      return;
    }
    const request = ++profileRequest;
    profileSaving = true;
    profileName.disabled = profileClose.disabled = profileSubmit.disabled = true;
    showProfileStatus('表示名を保存中…');
    try {
      const saved = await window.restaurantStore.saveProfileName(activeUser, name);
      window.dispatchEvent(new Event('restaurant-profile-change'));
      if (request !== profileRequest || !profileDialog.open) return;
      profileName.value = saved;
      showProfileStatus('表示名を保存しました。');
    } catch (error) {
      if (request === profileRequest && profileDialog.open) showProfileStatus(profileFailure(error), true);
    } finally {
      if (request === profileRequest) {
        profileSaving = false;
        profileName.disabled = profileClose.disabled = profileSubmit.disabled = false;
        if (profileDialog.open) profileSubmit.focus();
      }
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
    if (callback) void openPasswordForm(callback);
  });
})();
