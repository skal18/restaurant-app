const byId = (id) => document.getElementById(id);
const addButton = byId('add-restaurant');
const enrichmentButton = byId('enrichment-button');
const editor = byId('editor');
const form = byId('restaurant-form');
const urlInput = byId('restaurant-tabelog-url');
const basicsPanel = byId('restaurant-basics');
const visitFields = byId('restaurant-visit-fields');
const visitFieldsStatus = byId('restaurant-visit-fields-status');
const basicFields = [...basicsPanel.querySelectorAll('.form-grid input[name]')].map((input) => {
  const badge = document.createElement('span');
  badge.className = 'basic-field-missing';
  badge.textContent = '未取得';
  input.before(badge);
  return { input, badge };
});
const formError = byId('restaurant-error');
const saveButton = byId('save-restaurant');
const deleteDialog = byId('delete-dialog');
const deleteForm = deleteDialog.querySelector('form');
const deleteButton = deleteForm.querySelector('[value="delete"]');
const deleteError = byId('delete-error');
const list = byId('restaurants');
const search = byId('search');
const areaFilter = byId('area-filter');
const genreFilter = byId('genre-filter');
const sceneFilter = byId('scene-filter');
const enrichmentFilter = byId('enrichment-filter');
const budgetType = byId('budget-type');
const budgetLimit = byId('budget-limit');
const actualCostLimit = byId('actual-cost-limit');
const sort = byId('sort');
const sceneInputs = [...form.querySelectorAll('[name="scenes"]')];
const yen = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY' });
const visitPeriodLabels = { lunch: 'ランチ', dinner: 'ディナー', other: 'その他' };
const date = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium' });
const localDateTime = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo' });
const store = window.restaurantStore;
const photos = window.restaurantPhotos;
const storageError = byId('storage-error');
const permissionError = byId('permission-error');
const storageStatus = byId('storage-status');
const retryLoad = byId('retry-load');

let restaurants = [];
let editing = null;
let editingVisit = null;
let visitRequest = 0;
let deleting = null;
let invalidField = null;
let invalidDescription = null;
let saving = false;
let userId = null;
let permissionRequest = 0;
let checkingPermissions = false;
let canEdit = false;
let loading = false;
let loaded = false;

class PartialRestaurantSaveError extends Error {}

function saveErrorMessage(failure) {
  const cause = failure?.cause ?? failure ?? {};
  const code = cause.code;
  console.warn('Supabase: 保存を確認できませんでした。', { code, status: cause.status ?? cause.statusCode });
  if (failure instanceof PartialRestaurantSaveError) return failure.message;
  if (code === 'PGRST202') return '店舗情報の保存機能の設定を確認してください。';
  if (code === 'PGRST204' || code === '42703') {
    if (/latitude|longitude/i.test(cause.message ?? '')) {
      return '座標の保存には、Supabaseで add_restaurant_coordinates.sql の適用が必要です。';
    }
    return 'Supabaseに店舗情報の保存先の項目が見つかりません。データベースの設定を確認してください。';
  }
  if (code === 'RESTAURANT_NOT_CHANGED' || code === '42501') {
    return '店舗を変更できませんでした。編集権限を確認し、一覧を再読み込みしてからもう一度お試しください。';
  }
  if (code === '23505') return '同じ食べログの店舗URLがすでに登録されています。';
  if ((code === '23503' || code === '23001') && cause.message?.includes('restaurant_user_records_restaurant_fk')) {
    return 'この店舗には利用者の記録が残っているため、店舗を削除できません。';
  }
  if (code === '22P02' || code === '23514') {
    return '入力内容がSupabaseの項目の形式や範囲に合いません。変更した項目を確認してください。';
  }
  return '変更を確認できませんでした。通信状況や編集権限を確認し、再操作の前にページを再読み込みしてください。';
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function refreshOptions(field, select) {
  const selected = select.value;
  const values = [...new Set(restaurants.map((restaurant) => restaurant[field]).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ja'));
  select.replaceChildren(new Option('すべて', ''), ...values.map((value) => new Option(value, value)));
  select.value = values.includes(selected) ? selected : '';
  byId(field + '-options').replaceChildren(...values.map((value) => new Option(value, value)));
}

function facts(entries) {
  const details = element('dl', undefined, 'facts');
  for (const [label, value] of entries) {
    if (value !== '' && value != null) {
      details.append(element('dt', label), element('dd', value));
    }
  }
  return details;
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch {
    return null;
  }
  return null;
}

function restaurantTitle(restaurant) {
  return restaurant.name || '店名未設定';
}

function needsEnrichment(restaurant) {
  return [restaurant.name, restaurant.area, restaurant.genre].some((value) => !value?.trim());
}

function restaurantFacts(restaurant) {
  return [
    ['駅から', restaurant.walk == null ? null : '徒歩' + restaurant.walk + '分'],
    ['ランチ参考予算', restaurant.lunch == null ? null : yen.format(restaurant.lunch)],
    ['ディナー参考予算', restaurant.dinner == null ? null : yen.format(restaurant.dinner)],
  ];
}

function restaurantTags(restaurant) {
  const tags = element('div', undefined, 'tags');
  if (restaurant.genre) tags.append(element('span', restaurant.genre, 'tag genre-tag'));
  tags.append(...(restaurant.scenes ?? []).map((scene) => element('span', scene, 'tag')));
  return tags;
}

function restaurantLocation(restaurant) {
  return [restaurant.area, restaurant.station].filter(Boolean).join('  ·  ');
}

function isAddressReferencePoint(restaurant) {
  return ['address_base_registry', 'gsi_residential_address', 'mlit_block_location_reference']
    .includes(restaurant.coordinateSource);
}

function openRestaurantDetails(restaurant) {
  byId('restaurant-details-title').textContent = restaurantTitle(restaurant);
  const body = byId('restaurant-details-body');
  body.replaceChildren();
  photos.addGallery(body, restaurant);

  const intro = element('div', undefined, 'detail-summary');
  if (needsEnrichment(restaurant)) intro.append(element('span', '未補完', 'tag incomplete-tag'));
  if (isAddressReferencePoint(restaurant)) intro.append(element('span', 'おおよその位置（住所の参照点）', 'tag'));
  const location = restaurantLocation(restaurant);
  if (location) intro.append(element('p', location, 'card-meta'));
  const tags = restaurantTags(restaurant);
  if (tags.childElementCount) intro.append(tags);
  if (restaurant.tabelogRating != null) intro.append(element('span', '食べログ ' + restaurant.tabelogRating.toFixed(2), 'tabelog-rating'));
  if (intro.childElementCount) body.append(intro);

  const acquiredAt = Date.parse(restaurant.coordinateAcquiredAt);
  const coordinatePrecision = {
    basic_number_reference_point: '住所の基礎番号の参照点',
    residence_number_reference_point: '住居番号の参照点',
    block_reference_point: '街区の代表点',
    parcel_reference_point: '地番の代表点',
    nearby_parcel_reference_point: '近隣地番の代表点（個別確認）',
    manual_unspecified: '精度未指定',
  }[restaurant.coordinatePrecision];
  const activity = restaurant.activity;
  const editedAt = Date.parse(activity?.edited_at);
  const details = facts([
    ['登録者', activity?.creator_name ?? (activity?.creator_recorded ? '表示名未設定' : '記録なし')],
    ['登録日時（日本時間）', Number.isFinite(restaurant.createdAt) ? localDateTime.format(restaurant.createdAt) : null],
    ['最終編集者', activity?.editor_name ?? (activity?.editor_recorded ? '表示名未設定' : '記録なし')],
    ['最終編集日時（日本時間）', Number.isFinite(editedAt) ? localDateTime.format(editedAt) : null],
    ...restaurantFacts(restaurant),
    ['ジャンル詳細', restaurant.genreDetail],
    ['賑やかさ', restaurant.noise ? restaurant.noise + ' / 5' : null],
    ['営業時間', restaurant.hours],
    ['定休日', restaurant.holiday],
    ['住所', restaurant.address],
    ['座標の取得元', {
      address_base_registry: 'アドレス・ベース・レジストリ（デジタル庁）',
      gsi_residential_address: '国土地理院「住居表示住所」',
      mlit_block_location_reference: '街区レベル位置参照情報（国土交通省）',
      manual: '手動入力',
    }[restaurant.coordinateSource]],
    ['座標の精度', coordinatePrecision],
    ['座標の元データ', restaurant.coordinateDatasetFile],
    [restaurant.coordinateSource === 'manual' ? '座標の手動更新日時（日本時間）' : '座標の取得日時（日本時間）',
      Number.isFinite(acquiredAt) ? localDateTime.format(acquiredAt) : null],
    ['元の予算', formatImportedDetail(restaurant.museDetails?.budget)],
    ['おすすめ料理', formatImportedDetail(restaurant.museDetails?.recommended)],
  ]);
  if (details.childElementCount) body.append(details);
  const url = safeUrl(restaurant.tabelogUrl);
  if (url) {
    const link = element('a', '食べログで見る ↗', 'detail-link');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    body.append(link);
  }
  restaurantHistory.reset(restaurant.id);
  restaurantReviews.openDetails(restaurant.id);
  byId('restaurant-details').showModal();
}

function cardFor(restaurant) {
  const row = element('li');
  const card = element('article', undefined, 'card');
  row.append(card);
  const showDetails = () => openRestaurantDetails(restaurant);
  const cover = element('button', undefined, 'card-cover');
  const title = restaurantTitle(restaurant);
  const incomplete = needsEnrichment(restaurant);
  cover.type = 'button';
  cover.setAttribute('aria-label', title + 'の店舗詳細' + (incomplete ? '、未補完' : ''));
  cover.setAttribute('aria-haspopup', 'dialog');
  cover.addEventListener('click', showDetails);
  photos.addCover(cover, restaurant);
  if (incomplete) {
    const badges = element('span', undefined, 'card-flags');
    badges.append(element('span', '未補完', 'badge incomplete-tag'));
    cover.append(badges);
  }
  card.append(cover);

  const content = element('div', undefined, 'card-content');
  const header = element('header');
  const titleRow = element('div', undefined, 'restaurant-title-row');
  titleRow.append(element('h3', title));
  restaurantReviews.addRating(titleRow, restaurant.id);
  header.append(titleRow);
  const location = restaurantLocation(restaurant);
  if (location) header.append(element('p', location, 'card-meta'));
  const average = restaurantReviews.averageLabel(restaurant.id);
  if (userId && average) header.append(element('p', average, 'card-meta'));
  content.append(header);
  const tags = restaurantTags(restaurant);
  if (tags.childElementCount) content.append(tags);
  const overview = facts(restaurantFacts(restaurant));
  if (overview.childElementCount) content.append(overview);
  card.append(content);

  const footer = element('footer', undefined, 'card-footer');
  const attribution = element('div', undefined, 'card-attribution');
  if (restaurant.tabelogRating != null) attribution.append(element('small', '食べログ ' + restaurant.tabelogRating.toFixed(2), 'tabelog-rating'));
  if (Number.isFinite(restaurant.createdAt)) attribution.append(element('small', '登録 ' + date.format(restaurant.createdAt), 'card-registered'));
  if (restaurant.activity?.creator_name) {
    attribution.append(element('small', '登録者 ' + restaurant.activity.creator_name, 'card-registered'));
  }
  if (attribution.childElementCount) footer.append(attribution);
  const detailsButton = element('button', '店舗詳細', 'card-detail-link');
  detailsButton.type = 'button';
  detailsButton.setAttribute('aria-haspopup', 'dialog');
  detailsButton.addEventListener('click', showDetails);
  footer.append(detailsButton);
  if (canEdit) {
    const actions = element('div', undefined, 'actions');
    const editButton = element('button', '編集', 'secondary');
    const removeButton = element('button', '削除', 'delete-action');
    editButton.setAttribute('aria-label', title + 'を編集');
    removeButton.setAttribute('aria-label', title + 'を削除');
    editButton.addEventListener('click', () => openEditor(restaurant));
    removeButton.addEventListener('click', () => openDeleteDialog(restaurant));
    actions.append(editButton, removeButton);
    actions.classList.add('card-management');
    content.append(actions);
  }
  card.append(footer);
  return row;
}

function formatImportedDetail(value) {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

function normalizeName(text) {
  return (text ?? '').trim().normalize('NFKC').toLocaleLowerCase('ja');
}

function render() {
  const name = normalizeName(search.value);
  const limit = budgetLimit.validity.valid ? budgetLimit.valueAsNumber : NaN;
  const actualLimit = actualCostLimit.validity.valid ? actualCostLimit.valueAsNumber : NaN;
  const shown = restaurants.filter((restaurant) => {
    const incomplete = needsEnrichment(restaurant);
    const price = restaurant[budgetType.value];
    const record = restaurantReviews.record(restaurant.id);
    return (normalizeName(restaurantTitle(restaurant)).includes(name)
      || (incomplete && normalizeName(restaurant.tabelogUrl).includes(name)))
      && (!areaFilter.value || restaurant.area === areaFilter.value)
      && (!genreFilter.value || restaurant.genre === genreFilter.value)
      && (!sceneFilter.value || restaurant.scenes?.includes(sceneFilter.value))
      && (!enrichmentFilter.checked || incomplete)
      && (Number.isNaN(limit) || (price != null && price <= limit))
      && (Number.isNaN(actualLimit) || (record?.actual_cost != null && record.actual_cost <= actualLimit));
  });

  const newestFirst = (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
  const order = {
    newest: newestFirst,
    oldest: (a, b) => newestFirst(b, a),
    rating: (a, b) => (restaurantReviews.record(b.id)?.rating ?? -1) - (restaurantReviews.record(a.id)?.rating ?? -1) || newestFirst(a, b),
    'average-rating': (a, b) => restaurantReviews.average(b.id) - restaurantReviews.average(a.id) || newestFirst(a, b),
    lunch: (a, b) => (a.lunch ?? Infinity) - (b.lunch ?? Infinity) || newestFirst(a, b),
    dinner: (a, b) => (a.dinner ?? Infinity) - (b.dinner ?? Infinity) || newestFirst(a, b),
    'actual-low': (a, b) => (restaurantReviews.record(a.id)?.actual_cost ?? Infinity) - (restaurantReviews.record(b.id)?.actual_cost ?? Infinity) || newestFirst(a, b),
    'actual-high': (a, b) => (restaurantReviews.record(b.id)?.actual_cost ?? -Infinity) - (restaurantReviews.record(a.id)?.actual_cost ?? -Infinity) || newestFirst(a, b),
  };
  shown.sort(order[sort.value]);
  list.replaceChildren(...shown.map(cardFor));
  byId('result-count').textContent = loaded ? shown.length + '件' : '';
  byId('enrichment-count').textContent = loaded ? '未補完 ' + restaurants.filter(needsEnrichment).length + '件' : '';
  byId('enrichment-filter-label').hidden = !loaded;
  byId('empty-state').hidden = !loaded || shown.length !== 0;
  byId('empty-title').textContent = restaurants.length ? '条件に合うお店がありません' : '登録したお店はまだありません';
  let emptyDescription = canEdit ? '「お店を追加」から店名を登録できます。' : 'ここに登録されたお店が表示されます。';
  if (restaurants.length) emptyDescription = '検索や絞り込みの条件を調整してください。';
  byId('empty-description').textContent = emptyDescription;
  restaurantMap.update(shown, loaded);
}

function clearFormError() {
  formError.textContent = '';
  if (invalidField) {
    invalidField.removeAttribute('aria-invalid');
    if (invalidDescription) invalidField.setAttribute('aria-describedby', invalidDescription);
    else invalidField.removeAttribute('aria-describedby');
    invalidField = null;
  }
}

function showFieldError(field, message) {
  invalidField = field;
  invalidDescription = field.getAttribute('aria-describedby');
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', [invalidDescription, formError.id].filter(Boolean).join(' '));
  formError.textContent = message;
  if (basicsPanel.contains(field)) basicsPanel.open = true;
  field.focus();
}

function updateMissingBasics() {
  for (const { input, badge } of basicFields) badge.hidden = Boolean(input.value.trim());
  const missing = basicFields.filter(({ badge }) => !badge.hidden).length;
  byId('restaurant-basics-missing').textContent = missing ? '未取得 ' + missing + '項目' : '';
}

async function prepareVisitFields(restaurant) {
  const request = ++visitRequest;
  editingVisit = null;
  restaurantReviews.editorFields.fill(null);
  visitFields.disabled = Boolean(restaurant);
  visitFieldsStatus.hidden = !restaurant;
  saveButton.disabled = Boolean(restaurant);
  if (!restaurant) return;
  visitFieldsStatus.textContent = '自分の訪問記録を読み込み中…';
  try {
    const row = await store.ownRestaurantRecord(restaurant.id, userId);
    if (request !== visitRequest || !editor.open) return;
    editingVisit = row;
    restaurantReviews.editorFields.fill(row);
    visitFields.disabled = false;
    visitFieldsStatus.hidden = true;
  } catch {
    if (request === visitRequest && editor.open) {
      visitFieldsStatus.textContent = '訪問記録を読み込めませんでした。訪問記録を編集する場合は、この画面を開き直してください。';
    }
  } finally {
    if (request === visitRequest && editor.open) saveButton.disabled = false;
  }
}

function openEditor(restaurant = null) {
  if (!canEdit || !loaded || loading || saving) return;
  editing = restaurant;
  form.reset();
  basicsPanel.open = false;
  clearFormError();
  const importPanel = byId('restaurant-import');
  importPanel.hidden = Boolean(restaurant);
  importPanel.open = false;
  byId('import-message').textContent = '';
  byId('import-message').classList.remove('error');
  byId('manual-import-prompt').hidden = true;
  byId('editor-title').textContent = restaurant ? 'お店を編集' : 'お店を追加';
  saveButton.textContent = restaurant ? '保存' : '登録';
  if (restaurant) {
    for (const field of form.elements) {
      if (field.name && field.name !== 'scenes' && !visitFields.contains(field) && restaurant[field.name] != null) {
        field.value = restaurant[field.name];
      }
    }
    for (const input of sceneInputs) input.checked = restaurant.scenes?.includes(input.value) ?? false;
  }
  updateMissingBasics();
  photos.open(restaurant?.photoPaths);
  editor.showModal();
  editor.querySelector('.dialog-body').scrollTop = 0;
  void prepareVisitFields(restaurant);
}

function openDeleteDialog(restaurant) {
  if (!canEdit || !loaded || loading || saving) return;
  deleting = restaurant;
  deleteError.textContent = '';
  byId('delete-message').textContent = '「' + restaurantTitle(restaurant) + '」を削除しますか？';
  deleteDialog.showModal();
}

async function persist(operation, applyResult, dialog, submitButton, error, progress, progressText) {
  saving = true;
  const controls = [...dialog.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled')];
  for (const control of controls) control.disabled = true;
  progress.textContent = progressText;
  progress.hidden = false;
  let changed;
  try {
    changed = await operation();
  } catch (failure) {
    const message = saveErrorMessage(failure);
    if (dialog.open) {
      error.textContent = message;
      return;
    }
    storageError.textContent = message;
    return;
  } finally {
    saving = false;
    for (const control of controls) control.disabled = false;
    progress.textContent = '';
    progress.hidden = true;
    if (dialog.open) submitButton.focus();
  }
  restaurants = applyResult(changed);
  if (dialog.open) dialog.close();
  refreshOptions('area', areaFilter);
  refreshOptions('genre', genreFilter);
  render();
  if (canEdit && !document.activeElement?.closest('main')) addButton.focus();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!canEdit || saving || saveButton.disabled) return;
  clearFormError();
  if (photos.isProcessing()) {
    formError.textContent = '写真のプレビューができてから保存してください。';
    return;
  }
  const data = new FormData(form);
  for (const name of restaurantReviews.personalFieldNames) data.delete(name);
  const restaurant = Object.fromEntries([...data].map(([key, value]) => [key, value.trim()]));
  for (const field of ['tabelogRating', 'walk', 'lunch', 'dinner', 'noise', 'latitude', 'longitude']) {
    restaurant[field] = restaurant[field] === '' ? null : Number(restaurant[field]);
  }
  restaurant.scenes = data.getAll('scenes');
  if (editing?.name && !restaurant.name) {
    showFieldError(form.elements.name, '店名を入力してください。');
    return;
  }
  if (!restaurant.name && !tabelogShopKey(restaurant.tabelogUrl)) {
    showFieldError(urlInput, '食べログの店舗URLを入力するか、「店舗情報（自動補完）」を開いて店名を入力してください。');
    return;
  }
  const previous = editing;
  const changed = new Set(previous ? store.changedFields(previous, restaurant) : Object.keys(restaurant));
  const invalid = [...form.elements].find((field) => field.willValidate
    && (field.validity.badInput || ((changed.has(field.name) || visitFields.contains(field)) && !field.validity.valid)));
  if (invalid) {
    showFieldError(invalid, invalid.validationMessage);
    return;
  }
  if ((restaurant.latitude === null) !== (restaurant.longitude === null)) {
    const missing = restaurant.latitude === null ? form.elements.latitude : form.elements.longitude;
    showFieldError(missing, '緯度と経度を両方入力するか、両方を空欄にしてください。');
    return;
  }
  if (changed.has('tabelogUrl') && restaurant.tabelogUrl && !safeUrl(restaurant.tabelogUrl)) {
    showFieldError(form.elements.tabelogUrl, 'http:// または https:// で始まるURLを入力してください。');
    return;
  }
  const photoDraft = photos.changes();
  const visitDraft = visitFields.disabled ? null : restaurantReviews.editorFields.read();
  const saveVisit = visitDraft && restaurantReviews.changedEditorRecord(editingVisit, visitDraft);
  const hadVisit = Boolean(editingVisit);
  const visitOwner = userId;
  const aiFields = previous ? [] : restaurantImport.aiFields();
  const progress = byId('restaurant-progress');
  const addOrReplace = (saved) => previous
    ? restaurants.map((item) => item.id === saved.id ? saved : item) : [saved, ...restaurants];
  let visitSaved = false;
  await persist(
    async () => {
      const saved = !previous ? await store.create(restaurant, aiFields)
        : changed.size ? await store.update(previous, restaurant) : { ...previous };
      saved.photoPaths = previous?.photoPaths ?? [];
      saved.activity = previous?.activity ?? null;
      let savingPhotos = Boolean(photoDraft);
      try {
        if (photoDraft) {
          saved.photoPaths = await photos.save(saved.id, photoDraft, progress);
          savingPhotos = false;
        }
        if (saveVisit) {
          await restaurantReviews.saveRecord(saved.id, visitOwner, visitDraft, hadVisit);
          visitSaved = true;
        }
      } catch (failure) {
        await store.loadActivity([saved]);
        restaurants = addOrReplace(saved);
        if (editor.open && userId === visitOwner) {
          if (photoDraft && !savingPhotos) photos.open(saved.photoPaths);
          editing = saved;
          byId('editor-title').textContent = 'お店を編集';
          saveButton.textContent = '保存';
          byId('restaurant-import').hidden = true;
        }
        refreshOptions('area', areaFilter);
        refreshOptions('genre', genreFilter);
        render();
        const message = savingPhotos
          ? '店舗情報は保存済みです。写真の保存を確認できなかったため、写真を確認して再試行してください。'
          : '店舗情報は保存済みです。訪問記録の保存を確認できなかったため、再試行してください。';
        throw new PartialRestaurantSaveError(message, { cause: failure });
      }
      await store.loadActivity([saved]);
      return saved;
    },
    addOrReplace, editor, saveButton, formError, progress, '保存中…',
  );
  if (visitSaved) void restaurantReviews.loadRatings(restaurants.map(({ id }) => id));
});

deleteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!canEdit || saving) return;
  if (event.submitter !== deleteButton) {
    deleteDialog.close();
    return;
  }
  deleteError.textContent = '';
  const previous = deleting;
  await persist(
    async () => {
      const id = await store.remove(previous);
      void photos.cleanup();
      return id;
    },
    (id) => restaurants.filter((item) => item.id !== id),
    deleteDialog, deleteButton, deleteError, byId('delete-progress'), '削除中…',
  );
});

addButton.addEventListener('click', () => openEditor());
function setEditingAllowed(allowed) {
  if (canEdit === allowed) return;
  canEdit = allowed;
  restaurantHistory.updateAccess();
  addButton.hidden = !allowed;
  enrichmentButton.hidden = !allowed;
  if (allowed) void photos.cleanup();
  if (!allowed) {
    if (editor.open) editor.close();
    if (deleteDialog.open) deleteDialog.close();
    const enrichmentDialog = byId('enrichment-dialog');
    if (enrichmentDialog.open && !saving) enrichmentDialog.close();
  }
  render();
}

window.addEventListener('restaurant-auth-change', async (event) => {
  if (userId !== event.detail) {
    userId = event.detail;
    restaurantReviews.setAccount(userId);
    setEditingAllowed(false);
  }
  const request = ++permissionRequest;
  permissionError.textContent = '';
  checkingPermissions = Boolean(userId);
  if (!userId) return;
  // Let Supabase finish processing the auth event before requesting a session-backed API.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (request !== permissionRequest) return;
  try {
    const allowed = await store.canEdit();
    if (request === permissionRequest) setEditingAllowed(allowed);
  } catch (error) {
    if (request !== permissionRequest) return;
    setEditingAllowed(false);
    const code = error?.code;
    console.warn('Supabase: public.can_edit_restaurants の確認に失敗しました。', code || error?.name || 'unknown');
    permissionError.textContent = code === 'PGRST202'
      ? '編集権限の確認機能が Supabase に見つかりません。管理者は fix_permissions.sql を実行してください。店舗の閲覧・検索は引き続き利用できます。'
      : '編集権限を確認できませんでした。通信環境と Supabase の権限設定を確認し、ページを再読み込みしてください。店舗の閲覧・検索は引き続き利用できます。';
  } finally {
    if (request === permissionRequest) {
      checkingPermissions = false;
      window.dispatchEvent(new Event('restaurant-state-change'));
    }
  }
});
byId('cancel-restaurant').addEventListener('click', () => editor.close());
editor.addEventListener('close', () => {
  if (editor.open) return;
  visitRequest++;
  editingVisit = null;
  restaurantReviews.editorFields.fill(null);
  photos.reset();
});
form.addEventListener('input', (event) => {
  if (event.target === invalidField) clearFormError();
  if (basicsPanel.contains(event.target)) updateMissingBasics();
});
for (const dialog of [editor, deleteDialog]) {
  dialog.addEventListener('cancel', (event) => {
    if (saving) event.preventDefault();
  });
}
for (const filter of [search, budgetLimit, actualCostLimit]) filter.addEventListener('input', render);
for (const filter of [areaFilter, genreFilter, sceneFilter, enrichmentFilter, budgetType, sort]) {
  filter.addEventListener('change', render);
}
const filterToggle = byId('filter-toggle');
filterToggle.addEventListener('click', () => {
  const open = filterToggle.getAttribute('aria-expanded') === 'true';
  filterToggle.setAttribute('aria-expanded', String(!open));
});
sceneFilter.append(...sceneInputs.map((input) => new Option(input.value, input.value)));

async function loadRestaurants() {
  if (loading || saving) return;
  loading = true;
  addButton.disabled = true;
  enrichmentButton.disabled = true;
  retryLoad.hidden = true;
  storageError.textContent = '';
  storageStatus.textContent = 'お店を読み込み中…';
  storageStatus.hidden = false;
  window.dispatchEvent(new Event('restaurant-state-change'));
  try {
    restaurants = await store.load();
    await Promise.all([photos.load(restaurants), store.loadActivity(restaurants)]);
    loaded = true;
    void restaurantReviews.loadRatings(restaurants.map(({ id }) => id));
    if (canEdit) void photos.cleanup();
  } catch {
    storageError.textContent = 'お店を読み込めませんでした。通信環境を確認して、もう一度お試しください。';
    retryLoad.hidden = false;
  } finally {
    loading = false;
    addButton.disabled = !loaded;
    enrichmentButton.disabled = !loaded;
    storageStatus.textContent = '';
    storageStatus.hidden = true;
    window.dispatchEvent(new Event('restaurant-state-change'));
  }
  refreshOptions('area', areaFilter);
  refreshOptions('genre', genreFilter);
  render();
}

retryLoad.addEventListener('click', loadRestaurants);
window.addEventListener('restaurant-profile-change', async () => {
  const current = restaurants;
  await store.loadActivity(current);
  if (current === restaurants) render();
});
loadRestaurants();
window.setInterval(() => { if (canEdit) void photos.cleanup(); }, 60000);
