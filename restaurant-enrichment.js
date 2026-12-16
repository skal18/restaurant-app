(() => {
  const dialog = byId('enrichment-dialog');
  const draftForm = byId('draft-form');
  const draftUrl = byId('draft-url');
  const draftMessage = byId('draft-message');
  const draftValidation = restaurantValidation.attach(draftForm, {
    locked: () => saving,
    rules: () => new Map([[draftUrl, restaurantValidation.tabelogError(draftUrl, { maxLength: 2048 })]]),
  });
  const exportText = byId('enrichment-export');
  const copy = byId('enrichment-copy');
  const download = byId('enrichment-download');
  const copyMessage = byId('enrichment-copy-message');
  const input = byId('enrichment-json');
  const importForm = byId('enrichment-import-form');
  const coordinateForm = byId('coordinate-import-form');
  const coordinateInput = byId('coordinate-import-json');
  const coordinateStatus = byId('coordinate-import-status');
  const results = byId('enrichment-result');
  const errors = byId('enrichment-errors');
  const close = byId('enrichment-close');
  const setup = byId('enrichment-setup');
  const sharedPanel = byId('shared-restaurant');
  const sharedStatus = byId('shared-restaurant-status');
  const resumeShare = byId('resume-shared-restaurant');
  const dismissShare = byId('dismiss-shared-restaurant');
  const loginButton = byId('login-button');
  const shareKey = 'shared-tabelog';
  const pendingShareKey = 'restaurant-app:shared-tabelog';
  let sharedUrl = getSharedUrl();
  const fields = {
    name: '店名', area: 'エリア', genre: 'ジャンル', genre_detail: 'ジャンル詳細',
    station: '最寄り駅', walk: '徒歩時間', hours: '営業時間', holiday: '定休日',
    address: '住所', tabelog_rating: '食べログ評価', lunch: 'ランチ予算', dinner: 'ディナー予算',
  };
  const aliases = { genre_detail: 'genreDetail', walk: 'walkMinutes', tabelog_rating: 'tabelogRating' };
  const numericFields = new Set(['walk', 'tabelog_rating', 'lunch', 'dinner']);

  function refreshExport() {
    const rows = restaurants.filter((restaurant) => needsEnrichment(restaurant) && tabelogShopKey(restaurant.tabelogUrl))
      .map((restaurant) => ({ id: restaurant.id, tabelog_url: restaurant.tabelogUrl }));
    exportText.value = JSON.stringify(rows, null, 2);
    copy.disabled = download.disabled = !rows.length;
    copyMessage.textContent = rows.length ? rows.length + '件を出力できます。' : '書き出せる未補完店舗はありません。';
  }

  function setMessage(node, text, error = false) {
    node.textContent = text;
    node.classList.toggle('error', error);
  }

  function errorText(error) {
    if (error?.code === '23505') return '同じ食べログの店舗がすでに登録されています。';
    if (error?.code === 'PGRST202') {
      setup.hidden = false;
      return 'Supabaseに仮登録・補完の設定が見つかりません。';
    }
    if (error?.code === '42501') return '編集権限がありません。';
    if (error?.code === '22023') return '店舗IDと食べログURLの組み合わせ、または入力値を確認してください。';
    return '保存を確認できませんでした。通信状況を確認してください。';
  }

  function lockDialog() {
    const controls = [...dialog.querySelectorAll('button:enabled, input:enabled, textarea:enabled')];
    for (const control of controls) control.disabled = true;
    return () => { for (const control of controls) control.disabled = false; };
  }

  function getSharedUrl() {
    const page = new URL(location.href);
    const params = new URLSearchParams(page.hash.slice(1));
    let value = params.get(shareKey);
    if (value === null) {
      try { value = sessionStorage.getItem(pendingShareKey); } catch { /* Continue in memory. */ }
    } else {
      history.replaceState(history.state, '', page.pathname + page.search);
    }
    if (value === null) return null;
    const url = value.length <= 2048 && tabelogShopKey(value) ? safeUrl(value) ?? '' : '';
    try { sessionStorage.setItem(pendingShareKey, url); } catch { /* Continue in memory. */ }
    return url;
  }

  function clearShare() {
    sharedUrl = null;
    try { sessionStorage.removeItem(pendingShareKey); } catch { /* Continue in memory. */ }
    updateShare();
  }

  function updateShare() {
    sharedPanel.hidden = sharedUrl === null;
    resumeShare.hidden = true;
    if (sharedUrl === null) return;
    if (!sharedUrl) {
      sharedStatus.textContent = '共有内容に食べログの店舗URLが見つかりませんでした。';
    } else if (!userId) {
      sharedStatus.textContent = '共有された店舗を仮登録するにはログインしてください。';
      resumeShare.textContent = 'ログインして続ける';
      resumeShare.hidden = false;
      resumeShare.disabled = loginButton.disabled;
    } else if (checkingPermissions) {
      sharedStatus.textContent = '共有された店舗の登録に必要な編集権限を確認中です。';
    } else if (!canEdit) {
      sharedStatus.textContent = '共有された店舗を仮登録するには編集権限が必要です。';
    } else if (loading || !loaded) {
      sharedStatus.textContent = '一覧の読み込みが完了すると、共有された店舗を確認できます。';
    } else {
      sharedStatus.textContent = '食べログの店舗URLを受け取りました。';
      resumeShare.textContent = '仮登録へ進む';
      resumeShare.hidden = false;
      resumeShare.disabled = false;
    }
  }

  function openEnrichment(url = '') {
    if (!canEdit || !loaded || loading || saving) return;
    draftForm.reset();
    draftUrl.value = url;
    draftValidation.reset();
    importForm.reset();
    coordinateForm.reset();
    setMessage(coordinateStatus, '');
    setMessage(draftMessage, '');
    setMessage(results, '');
    errors.replaceChildren();
    setup.hidden = true;
    refreshExport();
    dialog.showModal();
  }

  enrichmentButton.addEventListener('click', () => openEnrichment());
  resumeShare.addEventListener('click', () => {
    if (!userId) loginButton.click();
    else if (sharedUrl && !checkingPermissions) openEnrichment(sharedUrl);
  });
  dismissShare.addEventListener('click', () => {
    clearShare();
    (canEdit && loaded ? enrichmentButton : byId('search')).focus();
  });
  window.addEventListener('restaurant-auth-change', updateShare);
  window.addEventListener('restaurant-state-change', updateShare);
  updateShare();
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });

  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(exportText.value);
      copyMessage.textContent = 'JSONをコピーしました。';
    } catch {
      exportText.focus();
      exportText.select();
      copyMessage.textContent = '自動でコピーできませんでした。選択したJSONをコピーしてください。';
    }
  });
  download.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([exportText.value], { type: 'application/json' }));
    const link = element('a');
    link.href = url;
    link.download = 'restaurants-to-enrich.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  draftForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!canEdit || loading || saving || !draftValidation.validate()) return;
    const url = draftUrl.value.trim();
    const key = tabelogShopKey(url);
    if (restaurants.some((restaurant) => tabelogShopKey(restaurant.tabelogUrl) === key)) {
      setMessage(draftMessage, '同じ食べログの店舗がすでに登録されています。', true);
      if (tabelogShopKey(sharedUrl) === key) clearShare();
      return;
    }
    saving = true;
    const unlock = lockDialog();
    setMessage(draftMessage, '仮登録中…');
    let saved = false;
    try {
      await store.createDraft(url);
      saved = true;
      if (tabelogShopKey(sharedUrl) === key) clearShare();
      draftForm.reset();
      setMessage(draftMessage, '仮登録しました。一覧では「店名未設定」「未補完」と表示されます。');
    } catch (error) {
      setMessage(draftMessage, errorText(error), true);
      if (error?.code === '23505' && tabelogShopKey(sharedUrl) === key) clearShare();
    } finally {
      saving = false;
      unlock();
      draftValidation.refresh();
    }
    if (saved) {
      await loadRestaurants();
      refreshExport();
    }
  });

  function parseJson(text) {
    const trimmed = text.trim();
    const fence = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i);
    return JSON.parse(fence ? fence[1] : trimmed);
  }

  function parseRows(text) {
    const data = parseJson(text);
    const rows = Array.isArray(data) ? data : data?.restaurants;
    if (!Array.isArray(rows) || !rows.length) throw new Error('店舗情報を配列で貼り付けてください。');
    return rows;
  }

  function readRow(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('店舗情報の形式を確認してください。');
    const id = typeof row.id === 'string' ? row.id.trim().toLowerCase() : '';
    const url = row.tabelog_url ?? row.tabelogUrl;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !tabelogShopKey(url) || !safeUrl(url)) {
      throw new Error('書き出したIDと食べログの店舗URLを指定してください。');
    }
    const patch = {};
    for (const [key, label] of Object.entries(fields)) {
      const value = row[key] ?? (Object.hasOwn(aliases, key) ? row[aliases[key]] : undefined);
      if (value == null || (typeof value === 'string' && !value.trim())) continue;
      if (numericFields.has(key)) {
        const number = typeof value === 'number' ? value
          : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
        const valid = key === 'tabelog_rating'
          ? number <= 5 && Math.abs(number * 100 - Math.round(number * 100)) < 1e-8
          : number <= 2147483647 && (key === 'walk' || Number.isInteger(number));
        if (!valid || number < 0) throw new Error(label + 'の数値を確認してください。');
        patch[key] = number;
      } else {
        if (typeof value !== 'string') throw new Error(label + 'は文字列にしてください。');
        patch[key] = value.trim();
      }
    }
    return { id, url, patch };
  }

  importForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!canEdit || loading || saving) return;
    errors.replaceChildren();
    let rows;
    try {
      rows = parseRows(input.value);
    } catch (error) {
      setMessage(results, error instanceof SyntaxError ? 'JSONの形式を確認してください。' : error.message, true);
      return;
    }
    saving = true;
    const aiAssisted = byId('enrichment-ai').checked;
    const actor = userId;
    const unlock = lockDialog();
    let applied = 0;
    let skipped = 0;
    let failed = 0;
    try {
      for (const [index, row] of rows.entries()) {
        setMessage(results, '補完中… ' + (index + 1) + ' / ' + rows.length);
        try {
          const { id, url, patch } = readRow(row);
          if (userId !== actor || !canEdit) throw new Error('編集権限を確認できませんでした。');
          if (!Object.keys(patch).length) { skipped++; continue; }
          if (await store.enrich(id, url, patch, aiAssisted)) applied++;
          else skipped++;
        } catch (error) {
          const message = aiAssisted && error?.code === 'PGRST202'
            ? 'AI補完の履歴機能の設定が必要です。管理者に確認してください。'
            : error.code ? errorText(error) : error.message;
          errors.append(element('li', (index + 1) + '件目：' + message));
          failed++;
        }
      }
    } finally {
      saving = false;
      unlock();
      setMessage(results, '反映 ' + applied + '件、変更なし ' + skipped + '件、失敗 ' + failed + '件', failed > 0);
      if (applied) {
        await loadRestaurants();
        refreshExport();
      }
    }
  });

  coordinateForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!canEdit || !loaded || loading || saving) return;
    let report;
    try {
      report = parseJson(coordinateInput.value);
    } catch {
      setMessage(coordinateStatus, '座標の確認結果JSONの形式を確認してください。', true);
      return;
    }
    if (report?.mode !== 'reviewed_coordinates' || !Array.isArray(report.approved) || !report.approved.length) {
      setMessage(coordinateStatus, '反映対象が入った座標の確認結果JSONを貼り付けてください。', true);
      return;
    }
    saving = true;
    const unlock = lockDialog();
    setMessage(coordinateStatus, '座標を反映中…');
    let applied = 0;
    try {
      const counts = await store.applyCoordinateReview(report.approved);
      applied = counts.applied;
      setMessage(coordinateStatus, '反映 ' + applied + '件、保留 ' + counts.skipped + '件');
    } catch (error) {
      const message = error?.code === 'PGRST202'
        ? 'Supabaseで add_restaurant_coordinate_provenance.sql を適用してください。'
        : error?.code === '42501' ? '編集権限がありません。'
        : '座標を反映できませんでした。確認結果JSONと通信状況を確認してください。';
      setMessage(coordinateStatus, message, true);
    } finally {
      saving = false;
      unlock();
    }
    if (applied) await loadRestaurants();
  });
})();
