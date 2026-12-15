const restaurantHistory = (() => {
  const dialog = document.getElementById('restaurant-details');
  const panel = document.getElementById('restaurant-history');
  const status = document.getElementById('restaurant-history-status');
  const list = document.getElementById('restaurant-history-events');
  const more = document.getElementById('restaurant-history-more');
  const pageSize = 20;
  const fields = {
    name: '店名', rating: '自分の評価', tabelog_rating: '食べログの評価点', area: 'エリア', genre: 'ジャンル',
    station: '最寄り駅', walk: '徒歩時間（分）', lunch: 'ランチ予算（円）', dinner: 'ディナー予算（円）',
    noise: '賑やかさ', scenes: '利用シーン', hours: '営業時間', holiday: '定休日', address: '住所',
    tabelog_url: '食べログのURL', notes: '感想・メモ', actual_cost: '実際の金額（円）',
    visit_period: '利用時間帯', genre_detail: 'ジャンル詳細', muse_details: '取り込み情報',
    latitude: '緯度', longitude: '経度', coordinate_source: '座標の取得元',
    coordinate_precision: '座標の精度', coordinate_acquired_at: '座標の取得日時',
  };
  const eventNames = { created: '店舗を登録', edited: '店舗情報を編集', deleted: '店舗を削除', photos: '写真を編集' };
  const origins = { human: '人による編集', ai: 'AIによる更新', system: 'システムによる更新', unattributed: '更新元の記録なし' };
  const automationSources = {
    chatgpt_supabase: 'ChatGPTのSupabase連携', morning_enrichment: '毎朝の自動補完', system_maintenance: '管理用処理',
  };
  let id;
  let request = 0;
  let cursor = null;
  let started = false;

  function reset(restaurantId) {
    id = restaurantId;
    request++;
    cursor = null;
    started = false;
    panel.open = false;
    panel.hidden = !id || !canEdit;
    status.textContent = '';
    list.replaceChildren();
    more.hidden = true;
    more.disabled = false;
  }

  function formatValue(key, value) {
    if (value == null || value === '') return '未設定';
    if (key === 'visit_period') return visitPeriodLabels[value] ?? String(value);
    if (Array.isArray(value)) return value.join('、') || 'なし';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  function renderEvent(event) {
    const item = element('li', undefined, 'history-event');
    const source = automationSources[event.automation_source];
    const actor = event.actor_name ?? (event.actor_recorded ? '表示名未設定' : source ? null : '編集者の記録なし');
    const occurredAt = Date.parse(event.occurred_at);
    const context = [actor, origins[event.origin] ?? event.origin, source === actor ? null : source].filter(Boolean);
    if (Number.isFinite(occurredAt)) context.unshift(localDateTime.format(occurredAt));
    item.append(element('h4', eventNames[event.event_type] ?? '変更'), element('p', context.join(' · '), 'card-meta'));
    if (event.event_type === 'photos') {
      const entries = element('ul', undefined, 'history-photos');
      for (const [key, label] of [['added', '写真を追加'], ['removed', '写真を削除']]) {
        for (const photo of event.changes[key] ?? []) {
          const line = element('li', label + '（' + photo.position + ' 枚目）');
          line.title = photo.path;
          entries.append(line);
        }
      }
      if (event.changes.reordered) entries.append(element('li', '写真の順番を変更'));
      item.append(entries);
      return item;
    }
    const differences = Object.entries(event.changes).filter(([key]) => key !== 'status').map(([key, value]) => {
      const label = (fields[key] ?? key) + (event.ai_fields.includes(key) ? '（AI資料の使用を申告）' : '');
      const before = formatValue(key, value.before);
      const after = formatValue(key, value.after);
      const text = event.event_type === 'created' ? after
        : event.event_type === 'deleted' ? before : before + ' → ' + after;
      return [label, text];
    });
    if (event.event_type === 'edited' && !differences.length) return null;
    if (differences.length) item.append(facts(differences));
    return item;
  }

  async function loadPage() {
    if (!id || !canEdit || !panel.open) return;
    const currentRequest = ++request;
    more.disabled = true;
    status.textContent = '履歴を読み込み中…';
    try {
      const rows = await store.history(id, cursor);
      if (currentRequest !== request || !canEdit || !dialog.open) return;
      const visible = rows.slice(0, pageSize);
      list.append(...visible.map(renderEvent).filter(Boolean));
      cursor = visible.at(-1)?.event_id ?? cursor;
      status.textContent = list.childElementCount ? '' : rows.length > pageSize
        ? 'このページに表示する編集履歴はありません。' : '表示する編集履歴はありません。';
      more.textContent = '以前の履歴を表示';
      more.hidden = rows.length <= pageSize;
    } catch (error) {
      if (currentRequest !== request || !dialog.open) return;
      if (error?.code === '42501') {
        reset(id);
        panel.hidden = true;
        return;
      }
      status.textContent = error?.code === 'PGRST202' ? '編集履歴の設定が必要です。管理者に確認してください。'
        : '編集履歴を読み込めませんでした。';
      more.textContent = '履歴を再読み込み';
      more.hidden = error?.code === 'PGRST202';
    } finally {
      if (currentRequest === request) more.disabled = false;
    }
  }

  panel.addEventListener('toggle', () => {
    if (panel.open && !started) {
      started = true;
      void loadPage();
    }
  });
  more.addEventListener('click', loadPage);
  dialog.addEventListener('close', () => { if (!dialog.open) reset(null); });
  return { reset, updateAccess() { reset(id); } };
})();
