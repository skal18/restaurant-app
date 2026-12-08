const byId = (id) => document.getElementById(id);
const addButton = byId('add-restaurant');
const editor = byId('editor');
const form = byId('restaurant-form');
const nameInput = byId('restaurant-name');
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
const statusFilter = byId('status-filter');
const budgetType = byId('budget-type');
const budgetLimit = byId('budget-limit');
const actualCostLimit = byId('actual-cost-limit');
const sort = byId('sort');
const sceneInputs = [...form.querySelectorAll('[name="scenes"]')];
const yen = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY' });
const visitPeriodLabels = { lunch: 'ランチ', dinner: 'ディナー', other: 'その他' };
const date = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium' });
const store = window.restaurantStore;
const photos = window.restaurantPhotos;
const storageError = byId('storage-error');
const permissionError = byId('permission-error');
const storageStatus = byId('storage-status');
const retryLoad = byId('retry-load');

let restaurants = [];
let editing = null;
let deleting = null;
let invalidField = null;
let saving = false;
let userId = null;
let permissionRequest = 0;
let canEdit = false;
let loading = false;
let loaded = false;

class PhotoSaveError extends Error {}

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

function cardFor(restaurant) {
  const row = element('li');
  const card = element('article', undefined, 'card');
  row.append(card);
  photos.addCover(card, restaurant);
  const header = element('header');
  const visited = restaurant.status === 'visited';
  header.append(
    element('span', visited ? '訪問済み' : '行きたい', visited ? 'badge visited' : 'badge'),
    element('h3', restaurant.name),
  );
  const location = [restaurant.area, restaurant.genre, restaurant.station].filter(Boolean).join(' / ');
  if (location) header.append(element('p', location, 'card-meta'));
  card.append(header);

  const ratings = element('div', undefined, 'ratings');
  if (restaurant.rating != null) ratings.append(element('span', '自分 ' + restaurant.rating.toFixed(1)));
  if (restaurant.tabelogRating != null) ratings.append(element('span', '食べログ ' + restaurant.tabelogRating.toFixed(2)));
  if (ratings.childElementCount) card.append(ratings);

  const overview = facts([
    ['駅から', restaurant.walk == null ? null : '徒歩' + restaurant.walk + '分'],
    ['ランチ予算', restaurant.lunch == null ? null : yen.format(restaurant.lunch)],
    ['ディナー予算', restaurant.dinner == null ? null : yen.format(restaurant.dinner)],
    ['実際の金額（1人）', restaurant.actualCost == null ? null : yen.format(restaurant.actualCost)],
    ['利用時間帯', visitPeriodLabels[restaurant.visitPeriod]],
  ]);
  if (overview.childElementCount) card.append(overview);

  if (restaurant.scenes?.length) {
    const tags = element('div', undefined, 'tags');
    tags.append(...restaurant.scenes.map((scene) => element('span', scene, 'tag')));
    card.append(tags);
  }

  const extra = facts([
    ['賑やかさ', restaurant.noise ? restaurant.noise + ' / 5' : null],
    ['営業時間', restaurant.hours],
    ['定休日', restaurant.holiday],
    ['住所', restaurant.address],
  ]);
  const url = safeUrl(restaurant.tabelogUrl);
  if (extra.childElementCount || restaurant.notes || url) {
    const details = element('details');
    details.append(element('summary', '店舗詳細'));
    if (extra.childElementCount) details.append(extra);
    if (restaurant.notes) details.append(element('p', restaurant.notes, 'notes'));
    if (url) {
      const link = element('a', '食べログで見る');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      details.append(link);
    }
    card.append(details);
  }
  photos.addGallery(card, restaurant);

  const footer = element('footer', undefined, 'card-footer');
  if (Number.isFinite(restaurant.createdAt)) footer.append(element('small', '登録 ' + date.format(restaurant.createdAt)));
  if (canEdit) {
    const actions = element('div', undefined, 'actions');
    const editButton = element('button', '編集', 'secondary');
    const removeButton = element('button', '削除', 'delete-action');
    editButton.setAttribute('aria-label', restaurant.name + 'を編集');
    removeButton.setAttribute('aria-label', restaurant.name + 'を削除');
    editButton.addEventListener('click', () => openEditor(restaurant));
    removeButton.addEventListener('click', () => openDeleteDialog(restaurant));
    actions.append(editButton, removeButton);
    footer.append(actions);
  }
  if (footer.childElementCount) card.append(footer);
  return row;
}

function normalizeName(text) {
  return text.trim().normalize('NFKC').toLocaleLowerCase('ja');
}

function render() {
  const name = normalizeName(search.value);
  const limit = budgetLimit.validity.valid ? budgetLimit.valueAsNumber : NaN;
  const actualLimit = actualCostLimit.validity.valid ? actualCostLimit.valueAsNumber : NaN;
  const shown = restaurants.filter((restaurant) => {
    const price = restaurant[budgetType.value];
    return normalizeName(restaurant.name).includes(name)
      && (!areaFilter.value || restaurant.area === areaFilter.value)
      && (!genreFilter.value || restaurant.genre === genreFilter.value)
      && (!sceneFilter.value || restaurant.scenes?.includes(sceneFilter.value))
      && (!statusFilter.value || (restaurant.status ?? 'wishlist') === statusFilter.value)
      && (Number.isNaN(limit) || (price != null && price <= limit))
      && (Number.isNaN(actualLimit) || (restaurant.actualCost != null && restaurant.actualCost <= actualLimit));
  });

  const newestFirst = (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
  const order = {
    newest: newestFirst,
    oldest: (a, b) => newestFirst(b, a),
    rating: (a, b) => (b.rating ?? -1) - (a.rating ?? -1) || newestFirst(a, b),
    lunch: (a, b) => (a.lunch ?? Infinity) - (b.lunch ?? Infinity) || newestFirst(a, b),
    dinner: (a, b) => (a.dinner ?? Infinity) - (b.dinner ?? Infinity) || newestFirst(a, b),
    'actual-low': (a, b) => (a.actualCost ?? Infinity) - (b.actualCost ?? Infinity) || newestFirst(a, b),
    'actual-high': (a, b) => (b.actualCost ?? -Infinity) - (a.actualCost ?? -Infinity) || newestFirst(a, b),
  };
  shown.sort(order[sort.value]);
  list.replaceChildren(...shown.map(cardFor));
  byId('result-count').textContent = loaded ? shown.length + '件' : '';
  byId('empty-state').hidden = !loaded || shown.length !== 0;
  byId('empty-title').textContent = restaurants.length ? '条件に合うお店がありません' : '登録したお店はまだありません';
  let emptyDescription = canEdit ? '「お店を追加」から店名を登録できます。' : 'ここに登録されたお店が表示されます。';
  if (restaurants.length) emptyDescription = '検索や絞り込みの条件を調整してください。';
  byId('empty-description').textContent = emptyDescription;
}

function clearFormError() {
  formError.textContent = '';
  if (invalidField) {
    invalidField.removeAttribute('aria-invalid');
    invalidField.removeAttribute('aria-describedby');
    invalidField = null;
  }
}

function showFieldError(field, message) {
  invalidField = field;
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', formError.id);
  formError.textContent = message;
  field.focus();
}

function openEditor(restaurant = null) {
  if (!canEdit || !loaded || loading || saving) return;
  editing = restaurant;
  form.reset();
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
      if (field.name && field.name !== 'scenes' && restaurant[field.name] != null) {
        field.value = restaurant[field.name];
      }
    }
    for (const input of sceneInputs) input.checked = restaurant.scenes?.includes(input.value) ?? false;
  }
  photos.open(restaurant?.photoPaths);
  editor.showModal();
  nameInput.focus();
}

function openDeleteDialog(restaurant) {
  if (!canEdit || !loaded || loading || saving) return;
  deleting = restaurant;
  deleteError.textContent = '';
  byId('delete-message').textContent = '「' + restaurant.name + '」を削除しますか？';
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
    const message = failure instanceof PhotoSaveError ? failure.message
      : '変更を確認できませんでした。通信状況や編集権限を確認し、再操作の前にページを再読み込みしてください。';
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
  if (!canEdit || saving) return;
  clearFormError();
  if (photos.isProcessing()) {
    formError.textContent = '写真のプレビューができてから保存してください。';
    return;
  }
  if (!nameInput.value.trim()) {
    showFieldError(nameInput, '店名を入力してください');
    return;
  }
  const invalid = form.querySelector(':invalid');
  if (invalid) {
    showFieldError(invalid, invalid.validationMessage);
    return;
  }

  const data = new FormData(form);
  const restaurant = Object.fromEntries([...data].map(([key, value]) => [key, value.trim()]));
  if (restaurant.tabelogUrl && !safeUrl(restaurant.tabelogUrl)) {
    showFieldError(form.elements.tabelogUrl, 'http:// または https:// で始まるURLを入力してください。');
    return;
  }
  for (const field of ['rating', 'tabelogRating', 'walk', 'lunch', 'dinner', 'noise', 'actualCost']) {
    restaurant[field] = restaurant[field] === '' ? null : Number(restaurant[field]);
  }
  restaurant.scenes = data.getAll('scenes');
  const previous = editing;
  const photoDraft = photos.changes();
  const progress = byId('restaurant-progress');
  const addOrReplace = (saved) => previous
    ? restaurants.map((item) => item.id === saved.id ? saved : item) : [saved, ...restaurants];
  await persist(
    async () => {
      const saved = previous ? await store.update(previous, restaurant) : await store.create(restaurant);
      saved.photoPaths = previous?.photoPaths ?? [];
      if (photoDraft) {
        try {
          saved.photoPaths = await photos.save(saved.id, photoDraft, progress);
        } catch {
          restaurants = addOrReplace(saved);
          editing = saved;
          refreshOptions('area', areaFilter);
          refreshOptions('genre', genreFilter);
          render();
          if (editor.open) {
            byId('editor-title').textContent = 'お店を編集';
            saveButton.textContent = '保存';
            byId('restaurant-import').hidden = true;
          }
          throw new PhotoSaveError('店舗情報は保存しましたが、写真の保存を確認できませんでした。写真を確認して再試行してください。別の画面で写真を編集した場合は、一覧を再読み込みしてください。');
        }
      }
      return saved;
    },
    addOrReplace, editor, saveButton, formError, progress, '保存中…',
  );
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
  addButton.hidden = !allowed;
  if (allowed) void photos.cleanup();
  if (!allowed) {
    if (editor.open) editor.close();
    if (deleteDialog.open) deleteDialog.close();
  }
  render();
}

window.addEventListener('restaurant-auth-change', async (event) => {
  if (userId !== event.detail) {
    userId = event.detail;
    setEditingAllowed(false);
  }
  const request = ++permissionRequest;
  permissionError.textContent = '';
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
  }
});
byId('cancel-restaurant').addEventListener('click', () => editor.close());
editor.addEventListener('close', photos.reset);
form.addEventListener('input', (event) => {
  if (event.target === invalidField) clearFormError();
});
for (const dialog of [editor, deleteDialog]) {
  dialog.addEventListener('cancel', (event) => {
    if (saving) event.preventDefault();
  });
}
for (const filter of [search, budgetLimit, actualCostLimit]) filter.addEventListener('input', render);
for (const filter of [areaFilter, genreFilter, sceneFilter, statusFilter, budgetType, sort]) {
  filter.addEventListener('change', render);
}
sceneFilter.append(...sceneInputs.map((input) => new Option(input.value, input.value)));

async function loadRestaurants() {
  if (loading || saving) return;
  loading = true;
  addButton.disabled = true;
  retryLoad.hidden = true;
  storageError.textContent = '';
  storageStatus.textContent = 'お店を読み込み中…';
  storageStatus.hidden = false;
  try {
    restaurants = await store.load();
    await photos.load(restaurants);
    loaded = true;
    if (canEdit) void photos.cleanup();
  } catch {
    storageError.textContent = 'お店を読み込めませんでした。通信環境を確認して、もう一度お試しください。';
    retryLoad.hidden = false;
  } finally {
    loading = false;
    addButton.disabled = !loaded;
    storageStatus.textContent = '';
    storageStatus.hidden = true;
  }
  refreshOptions('area', areaFilter);
  refreshOptions('genre', genreFilter);
  render();
}

retryLoad.addEventListener('click', loadRestaurants);
loadRestaurants();
window.setInterval(() => { if (canEdit) void photos.cleanup(); }, 60000);
