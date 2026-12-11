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
  let auth;
  let loginPending = false;
  let activeUser = null;
  let profileRequest = 0;
  let profileSaving = false;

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
  });
})();
