const restaurantReviews = (() => {
  const get = (id) => document.getElementById(id);
  const dialog = get('user-record-dialog');
  const form = get('user-record-form');
  const remove = get('user-record-delete');
  const error = get('user-record-error');
  const section = get('restaurant-reviews');
  const summary = get('restaurant-review-summary');
  const mine = get('restaurant-review-mine');
  const shared = get('restaurant-review-shared');
  const status = get('restaurant-review-status');
  const items = get('restaurant-review-items');
  const more = get('restaurant-review-more');
  const fields = ['visited_on', 'visit_period', 'rating', 'actual_cost', 'notes'];
  const ownFields = mountFields(get('user-record-fields'));
  const editorFields = mountFields(get('restaurant-visit-fields'), 'restaurant-editor-');
  const ownSorts = ['rating', 'actual-low', 'actual-high'];
  let account = null;
  let own = new Map();
  let ratings = new Map();
  let ownState = 'idle';
  let ratingsState = 'idle';
  let ownRequest = 0;
  let ratingsRequest = 0;
  let detailsRequest = 0;
  let restaurantId = null;
  let offset = 0;
  let editing = null;
  let pending = false;
  const validation = restaurantValidation.attach(form, { locked: () => pending });

  function record(id) { return own.get(id); }

  function mountFields(container, prefix = '') {
    container.append(get('visit-record-fields-template').content.cloneNode(true));
    for (const node of container.querySelectorAll('[id]')) node.id = prefix + node.id;
    for (const attribute of ['aria-describedby', 'aria-labelledby']) {
      for (const node of container.querySelectorAll(`[${attribute}]`)) {
        node.setAttribute(attribute, prefix + node.getAttribute(attribute));
      }
    }
    const sharing = container.querySelector('[name="share_notes"]');
    const visibility = get(prefix + 'review-notes-visibility');
    const drawVisibility = () => {
      visibility.textContent = sharing.checked
        ? '感想はログイン中の利用者が閲覧できます。'
        : '感想は自分だけが閲覧できます。';
    };
    sharing.addEventListener('change', drawVisibility);
    return {
      fill(row) {
        for (const key of fields) container.querySelector(`[name="${key}"]`).value = row?.[key] ?? '';
        sharing.checked = Boolean(row?.share_notes);
        drawVisibility();
      },
      read() {
        const { elements } = container.closest('form');
        const { rating, notes, actual_cost, visit_period, visited_on } = elements;
        return {
          rating: rating.value === '' ? null : Number(rating.value),
          notes: notes.value.trim() || null,
          actual_cost: actual_cost.value === '' ? null : Number(actual_cost.value),
          visit_period: visit_period.value || null,
          visited_on: visited_on.value || null,
          share_notes: sharing.checked,
        };
      },
    };
  }

  function changedEditorRecord(row, values) {
    return Object.entries(values).some(([key, value]) => {
      const baseline = row?.[key] ?? (key === 'share_notes' ? false : null);
      return typeof value === 'number' && baseline != null ? value !== Number(baseline) : value !== baseline;
    });
  }

  async function saveRecord(id, user, values, hasRecord) {
    const row = await store.saveRestaurantRecord(id, user, values, hasRecord);
    if (user === account) own.set(id, row);
    return row;
  }
  function average(id) { return Number(ratings.get(id)?.average_rating ?? -1); }
  function averageLabel(id) {
    const row = ratings.get(id);
    if (row) return '平均 ★ ' + Number(row.average_rating).toFixed(1) + '（' + row.rating_count + '人）';
    return ratingsState === 'ready' ? '評価なし' : '';
  }

  function addRating(title, id) {
    const rating = record(id)?.rating;
    const label = account
      ? (rating == null ? '自分の評価 —' : '自分 ★ ' + Number(rating).toFixed(1))
      : averageLabel(id);
    if (label) title.append(element('span', label, 'personal-rating'));
  }

  function cardRating(id) {
    const row = ratings.get(id);
    const panel = element('div', undefined, 'card-rating');
    panel.append(element('span', '平均評価', 'card-rating-label'));

    const score = element('span', undefined, 'card-rating-score');
    const star = element('span', '★', 'card-rating-star');
    star.setAttribute('aria-hidden', 'true');
    score.append(star, element('span', row ? Number(row.average_rating).toFixed(1) : '—'));
    panel.append(score);
    const count = row ? '評価 ' + row.rating_count + '人'
      : ratingsState === 'ready' ? '評価 0人'
      : ratingsState === 'error' ? '取得できません' : '読み込み中…';
    panel.append(element('span', count, 'card-rating-count'));

    if (account) {
      const rating = record(id)?.rating;
      const ownLabel = rating != null ? Number(rating).toFixed(1)
        : ownState === 'ready' ? '未評価'
        : ownState === 'error' ? '取得できません' : '読み込み中…';
      panel.append(element('span', '自分：' + ownLabel, 'card-rating-own'));
    }
    return panel;
  }

  function drawRatingSummary() {
    if (!restaurantId) return;
    const title = get('restaurant-details-title-row');
    title.querySelector('.personal-rating')?.remove();
    addRating(title, restaurantId);
    summary.textContent = averageLabel(restaurantId)
      || (ratingsState === 'error' ? '平均評価を取得できませんでした。' : '平均評価を読み込み中…');
  }

  function drawOwn() {
    if (!restaurantId) return;
    mine.replaceChildren();
    if (!account) return;
    if (ownState === 'error') {
      const retry = element('button', '自分の記録を再読み込み', 'secondary');
      retry.type = 'button';
      retry.addEventListener('click', loadOwn);
      mine.append(element('p', '自分の記録を読み込めませんでした。', 'error'), retry);
      return;
    }
    if (ownState !== 'ready') {
      mine.append(element('p', '自分の記録を読み込み中…'));
      return;
    }
    const row = record(restaurantId);
    if (row) {
      mine.append(element('h4', '自分の記録'), facts([
        ['評価', row.rating == null ? null : Number(row.rating).toFixed(1) + ' / 5'],
        ['実際に支払った金額', row.actual_cost == null ? null : yen.format(row.actual_cost)],
        ['利用時間帯', visitPeriodLabels[row.visit_period]],
        ['訪問日', row.visited_on],
      ]));
      if (row.notes) mine.append(element('p', row.notes, 'notes'));
      mine.append(element('small', row.share_notes ? '感想を共有中' : '感想は自分だけに表示'));
    }
    const button = element('button', row ? '自分の記録を編集' : '自分の記録を追加', 'secondary');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', openEditor);
    mine.append(button);
  }

  function redraw() {
    render();
    drawRatingSummary();
  }

  async function loadOwn() {
    if (!account) return;
    const request = ++ownRequest;
    ownState = 'loading';
    try {
      const rows = await store.ownRestaurantRecords(account);
      if (request !== ownRequest) return;
      own = rows;
      ownState = 'ready';
    } catch {
      if (request !== ownRequest) return;
      ownState = 'error';
    }
    redraw();
    drawOwn();
  }

  async function loadRatings(ids) {
    const request = ++ratingsRequest;
    ratingsState = 'loading';
    try {
      const rows = await store.restaurantRatings(ids);
      if (request !== ratingsRequest) return;
      ratings = rows;
      ratingsState = 'ready';
    } catch {
      if (request !== ratingsRequest) return;
      ratingsState = 'error';
    }
    redraw();
  }

  function setAccount(id) {
    if (account === id) return;
    account = id;
    own = new Map();
    ownState = id ? 'loading' : 'idle';
    const request = ++ownRequest;
    editing = null;
    if (dialog.open) dialog.close();
    form.reset();
    ownFields.fill(null);
    if (get('restaurant-details').open) get('restaurant-details').close();
    closeDetails();
    get('actual-cost-limit').closest('label').hidden = !id;
    const sort = get('sort');
    if (ownSorts.includes(sort.value)) sort.value = id ? 'newest' : 'average-rating';
    for (const value of ownSorts) sort.querySelector(`[value="${value}"]`).disabled = !id;
    get('actual-cost-limit').value = '';
    redraw();
    // Leave the Supabase auth event callback before calling the Data API.
    if (id) setTimeout(() => { if (request === ownRequest) void loadOwn(); }, 0);
  }

  function closeDetails() {
    restaurantId = null;
    detailsRequest += 1;
    mine.replaceChildren();
    items.replaceChildren();
    status.textContent = '';
    shared.hidden = true;
  }

  async function loadReviews() {
    if (!account || !restaurantId) return;
    const request = ++detailsRequest;
    const start = offset;
    more.hidden = true;
    status.textContent = '共有された記録を読み込み中…';
    try {
      const rows = await store.sharedRestaurantReviews(restaurantId, start);
      if (request !== detailsRequest) return;
      for (const row of rows.slice(0, 20)) {
        const item = element('li', undefined, 'restaurant-review');
        const name = row.display_name ?? (row.is_mine ? '自分' : '表示名未設定');
        item.append(element('strong', name + (row.is_mine && row.display_name ? '（自分）' : '')));
        if (row.rating != null) item.append(element('span', '★ ' + Number(row.rating).toFixed(1), 'personal-rating'));
        if (row.actual_cost != null) {
          const period = visitPeriodLabels[row.visit_period];
          item.append(element('p', '実際の支払額 ' + yen.format(row.actual_cost) + (period ? '（' + period + '）' : ''), 'review-payment'));
        }
        if (row.notes) item.append(element('p', row.notes, 'notes'));
        items.append(item);
      }
      offset += Math.min(rows.length, 20);
      more.textContent = 'もっと見る';
      more.hidden = rows.length <= 20;
      status.textContent = offset ? '' : '共有された記録はまだありません。';
    } catch {
      if (request !== detailsRequest) return;
      status.textContent = '共有された記録を読み込めませんでした。';
      more.textContent = '再読み込み';
      more.hidden = false;
    }
  }

  function openDetails(id) {
    restaurantId = id;
    section.hidden = false;
    items.replaceChildren();
    offset = 0;
    shared.hidden = !account;
    drawRatingSummary();
    drawOwn();
    void loadReviews();
  }

  function openEditor() {
    if (!account || !restaurantId || pending) return;
    const row = record(restaurantId);
    editing = { restaurantId, account, hasRecord: Boolean(row) };
    form.reset();
    error.textContent = '';
    remove.hidden = !row;
    ownFields.fill(row);
    validation.reset();
    dialog.showModal();
  }

  async function persist(removeRecord) {
    if (!editing || editing.account !== account || pending || (!removeRecord && !validation.validate())) return;
    const target = editing;
    const values = ownFields.read();
    pending = true;
    error.textContent = '';
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    try {
      if (removeRecord) {
        await store.deleteRestaurantRecord(target.restaurantId, target.account);
        if (target !== editing) return;
        own.delete(target.restaurantId);
      } else {
        await saveRecord(target.restaurantId, target.account, values, target.hasRecord);
        if (target !== editing) return;
      }
      dialog.close();
      openDetails(target.restaurantId);
      render();
      mine.querySelector('button')?.focus();
      void loadRatings(restaurants.map(({ id }) => id));
    } catch {
      if (target === editing) error.textContent = '記録を更新できませんでした。時間をおいて再度お試しください。';
    } finally {
      pending = false;
      for (const button of form.querySelectorAll('button')) button.disabled = false;
      validation.refresh();
    }
  }

  form.addEventListener('submit', (event) => { event.preventDefault(); void persist(false); });
  remove.addEventListener('click', () => {
    if (window.confirm('このお店の自分の記録を削除しますか？')) void persist(true);
  });
  get('user-record-cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (pending) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    editing = null;
    form.reset();
    ownFields.fill(null);
    error.textContent = '';
  });
  get('restaurant-details').addEventListener('close', () => {
    if (!get('restaurant-details').open) closeDetails();
  });
  more.addEventListener('click', loadReviews);
  return { record, average, averageLabel, addRating, cardRating, loadRatings, openDetails, setAccount, editorFields,
    changedEditorRecord, saveRecord, personalFieldNames: [...fields, 'share_notes'] };
})();
