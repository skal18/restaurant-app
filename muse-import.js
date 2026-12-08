(() => {
  const dialog = byId('muse-import-dialog');
  const form = byId('muse-import-form');
  const source = byId('muse-json');
  const preview = byId('muse-preview');
  const drafts = byId('muse-drafts');
  const confirm = byId('muse-confirm');
  const register = byId('muse-register');
  const error = byId('muse-error');
  const results = byId('muse-results');
  const previewButton = byId('muse-preview-button');
  const closeButton = byId('muse-cancel');
  const fieldLabels = {
    name: '店名', area: 'エリア', genre: 'ジャンル', genreDetail: 'ジャンル詳細',
    station: '最寄り駅', walk: '駅からの徒歩時間（分）', tabelogRating: '食べログ評価',
    tabelogUrl: '食べログURL', hours: '営業時間', holiday: '定休日', address: '住所',
    noise: '賑やかさ（1〜5）', scenes: '利用シーン',
    notes: '感想・メモ', extra: 'Museの追加情報（JSON）',
  };
  const detailKeys = ['budget', 'recommended', 'revisit', 'visitDate'];
  const numericFields = {
    walk: [/^\d+(?:\.\d+)?$/, 2147483647],
    tabelogRating: [/^\d+(?:\.\d{1,2})?$/, 5],
    noise: [/^[1-5]$/, 5],
  };
  const liveliness = new Map([['静か', 1], ['やや静か', 2], ['ほどよい', 3], ['にぎやか', 4], ['とてもにぎやか', 5]]);
  const sceneNames = new Map([
    ['一人', '一人'], ['ひとり', '一人'], ['1人', '一人'], ['お一人様', '一人'], ['一人ご飯', '一人'], ['ソロ', '一人'],
    ['友達', '友達'], ['友人', '友達'], ['友達と', '友達'], ['友人と', '友達'],
    ['デート', 'デート'], ['家族', '家族'], ['家族と', '家族'], ['家族連れ', '家族'],
  ]);
  let rows = [];
  let importing = false;

  function textValue(value) {
    if (value == null) return '';
    if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join('、');
    return typeof value === 'object' ? JSON.stringify(value) : String(value).trim();
  }

  function parseJson(text) {
    const fenced = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i);
    return JSON.parse(fenced ? fenced[1] : text);
  }

  function convert(data) {
    const originalScenes = Array.isArray(data.scenes) ? data.scenes.map(textValue).filter(Boolean)
      : textValue(data.scenes).split(/[、,／/]/).map((value) => value.trim()).filter(Boolean);
    const mapped = originalScenes.map((scene) => sceneNames.get(scene.normalize('NFKC')));
    const otherScenes = originalScenes.filter((_, index) => !mapped[index]);
    const noise = textValue(data.liveliness);
    const extra = Object.fromEntries(detailKeys.filter((key) => data[key] != null && data[key] !== '')
      .map((key) => [key, data[key]]));
    const originalUrl = textValue(data.tabelogUrl ?? data.tabelog_url);
    const notes = [
      textValue(data.review ?? data.notes),
      otherScenes.length ? 'Museの利用シーン：' + otherScenes.join('、') : '',
      noise && !liveliness.has(noise) ? 'Museの賑やかさ：' + noise : '',
    ].filter(Boolean).join('\n');
    return {
      name: textValue(data.name ?? data.restaurantName),
      area: textValue(data.area),
      genre: textValue(data.genre),
      genreDetail: textValue(data.genreDetail),
      station: textValue(data.station ?? data.nearestStation),
      walk: textValue(data.walkMinutes ?? data.walk).normalize('NFKC').replace(/^徒歩\s*|\s*分$/g, ''),
      tabelogRating: textValue(data.tabelogScore ?? data.tabelog_rating),
      tabelogUrl: originalUrl,
      hours: textValue(data.hours ?? data.businessHours ?? data.openingHours),
      holiday: textValue(data.closedDays ?? data.holiday),
      address: textValue(data.address),
      noise: liveliness.get(noise) ?? '',
      scenes: [...new Set(mapped.filter(Boolean))],
      notes,
      extra: Object.keys(extra).length ? JSON.stringify(extra, null, 2) : '',
    };
  }

  function duplicateUrl(value) {
    const safe = safeUrl(value);
    if (!safe) return '';
    const url = new URL(safe);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/+$/, '');
    // Tabelog's review, map and photo pages share the first four path segments.
    const restaurantPath = host === 'tabelog.com'
      ? path.match(/^\/[^/]+\/a\d+\/a\d+\/\d+(?=\/|$)/i)?.[0].toLowerCase()
      : null;
    return host + (restaurantPath ?? path);
  }

  function duplicateOf(restaurant, candidates) {
    const url = duplicateUrl(restaurant.tabelogUrl);
    const name = normalizeName(restaurant.name);
    return candidates.find((other) => {
      const otherUrl = duplicateUrl(other.tabelogUrl);
      if (url && otherUrl) return url === otherUrl;
      return name && name === normalizeName(other.name) && ['address', 'station', 'area'].some((key) => {
        const value = normalizeName(restaurant[key] ?? '');
        return value && value === normalizeName(other[key] ?? '');
      });
    });
  }

  function rowRestaurant(row) {
    const value = Object.fromEntries(Object.entries(row.inputs).map(([key, input]) => [
      key, key === 'scenes' ? [...input.querySelectorAll('input:checked')].map((box) => box.value) : input.value.trim(),
    ]));
    for (const [key, [format, upperBound]] of Object.entries(numericFields)) {
      if (!value[key]) {
        value[key] = null;
        continue;
      }
      if (!format.test(value[key]) || Number(value[key]) > upperBound) {
        throw new Error(fieldLabels[key] + 'の数値を確認してください。');
      }
      value[key] = Number(value[key]);
    }
    if (!value.name) throw new Error('店名を入力してください。');
    if (value.tabelogUrl && !safeUrl(value.tabelogUrl)) throw new Error('食べログURLは http:// または https:// で始まるURLにしてください。');
    const { extra, ...restaurant } = value;
    if (extra) {
      const data = parseJson(extra);
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some((key) => !detailKeys.includes(key))) {
        throw new Error('Museの追加情報に使えるキーは budget、recommended、revisit、visitDate です。');
      }
      restaurant.museDetails = data;
    }
    return { ...restaurant, status: 'visited' };
  }

  function updateRegister() {
    register.disabled = importing || !canEdit || !confirm.checked || !rows.some((row) => row.selected.checked && !row.saved);
  }

  function buildRow(data, index) {
    const panel = element('details', undefined, 'muse-draft');
    const summary = element('summary', data.name || '店舗 ' + (index + 1));
    const controls = element('fieldset');
    const selected = element('input');
    selected.type = 'checkbox';
    selected.checked = true;
    const selection = element('label', undefined, 'muse-check');
    selection.append(selected, 'この店舗を登録する');
    const fields = element('div', undefined, 'form-grid');
    const inputs = {};
    for (const [key, title] of Object.entries(fieldLabels)) {
      if (key === 'scenes') {
        const group = element('fieldset', undefined, 'wide');
        group.append(element('legend', title));
        const choices = element('div', undefined, 'scenes');
        for (const scene of new Set(sceneNames.values())) {
          const option = element('label');
          const checkbox = element('input');
          checkbox.type = 'checkbox';
          checkbox.value = scene;
          checkbox.checked = data.scenes.includes(scene);
          option.append(checkbox, scene);
          choices.append(option);
        }
        group.append(choices);
        fields.append(group);
        inputs[key] = choices;
        continue;
      }
      const multiline = key === 'notes' || key === 'extra';
      const label = element('label', title, multiline ? 'wide' : undefined);
      const input = element(multiline ? 'textarea' : 'input');
      if (multiline) input.rows = 4;
      if (Object.hasOwn(numericFields, key)) input.inputMode = key === 'noise' ? 'numeric' : 'decimal';
      input.value = data[key];
      label.append(input);
      fields.append(label);
      inputs[key] = input;
    }
    const outcome = element('p', undefined, 'muse-row-result');
    inputs.name.addEventListener('input', () => { summary.textContent = inputs.name.value.trim() || '店舗 ' + (index + 1); });
    controls.append(selection, fields);
    panel.append(summary, outcome, controls);
    return { panel, controls, selected, inputs, outcome, saved: false };
  }

  function clearPreview() {
    rows = [];
    confirm.checked = false;
    drafts.replaceChildren();
    preview.hidden = true;
    error.textContent = '';
    results.textContent = '';
    updateRegister();
  }

  source.addEventListener('input', clearPreview);
  previewButton.addEventListener('click', () => {
    clearPreview();
    try {
      const data = parseJson(source.value);
      const list = Array.isArray(data) ? data : data?.restaurants ?? data?.shops ?? data?.places ?? data?.data?.restaurants ?? data?.data;
      if (!Array.isArray(list) || !list.length || list.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
        throw new Error('店舗オブジェクトの配列、または restaurants などに店舗一覧があるJSONを貼り付けてください。');
      }
      const seen = [...restaurants];
      rows = list.map((item, index) => {
        const converted = convert(item);
        const row = buildRow(converted, index);
        const duplicate = duplicateOf(converted, seen);
        if (duplicate) row.outcome.textContent = '重複候補：' + duplicate.name + '（登録時にも確認します）';
        seen.push(converted);
        return row;
      });
      drafts.append(...rows.map((row) => row.panel));
      preview.hidden = false;
      results.textContent = rows.length + '件の店舗を読み取りました。';
    } catch (failure) {
      error.textContent = failure instanceof SyntaxError ? 'JSONを読み取れませんでした。形式を確認してください。' : failure.message;
    }
  });
  drafts.addEventListener('input', () => { confirm.checked = false; updateRegister(); });
  confirm.addEventListener('change', updateRegister);
  museButton.addEventListener('click', () => {
    if (!canEdit || !loaded || loading || saving) return;
    form.reset();
    clearPreview();
    dialog.showModal();
  });
  closeButton.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (importing) event.preventDefault(); });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!canEdit || !confirm.checked || importing || saving) return;
    const selected = rows.filter((row) => row.selected.checked && !row.saved);
    if (!selected.length) return;
    const importingUser = userId;
    importing = true;
    saving = true;
    const locked = [source, previewButton, closeButton, confirm, ...rows.map((row) => row.controls)];
    for (const control of locked) control.disabled = true;
    updateRegister();
    error.textContent = '';
    results.textContent = '重複チェック中…';
    let success = 0;
    let failed = 0;
    let skipped = 0;
    try {
      const existing = await store.load();
      for (const row of selected) {
        if (!canEdit || userId !== importingUser) {
          row.outcome.textContent = '未登録：編集中のアカウントが変わったか、編集権限がなくなりました。';
          failed++;
          continue;
        }
        try {
          const restaurant = rowRestaurant(row);
          const duplicate = duplicateOf(restaurant, existing);
          if (duplicate) {
            row.outcome.textContent = '重複のためスキップ：' + duplicate.name;
            skipped++;
            continue;
          }
          results.textContent = '登録中… ' + (success + failed + skipped + 1) + ' / ' + selected.length;
          const saved = await store.create(restaurant);
          existing.push(saved);
          row.saved = true;
          row.outcome.textContent = '登録しました。';
          success++;
        } catch (failure) {
          const message = failure instanceof SyntaxError ? 'Museの追加情報のJSONを確認してください。' : failure.message;
          row.outcome.textContent = '未登録：' + (message || 'Supabaseへの保存に失敗しました。');
          row.panel.open = true;
          failed++;
        }
      }
    } catch {
      failed = selected.length;
      for (const row of selected) row.outcome.textContent = '未登録：既存店舗の重複チェックができませんでした。';
      error.textContent = '既存の店舗を読み込めませんでした。通信状況を確認し、もう一度お試しください。';
    } finally {
      saving = false;
      importing = false;
      for (const control of locked) control.disabled = false;
      for (const row of rows) if (row.saved) row.controls.disabled = true;
      confirm.checked = false;
      updateRegister();
      results.textContent = '成功 ' + success + '件、失敗 ' + failed + '件、重複スキップ ' + skipped + '件';
      if (success) await loadRestaurants();
    }
  });
})();
