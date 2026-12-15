const restaurantImport = (() => {
  const form = document.getElementById('restaurant-form');
  const jsonInput = document.getElementById('restaurant-json');
  const message = document.getElementById('import-message');
  const manualPrompt = document.getElementById('manual-import-prompt');
  const promptText = document.getElementById('import-prompt-text');
  const ai = document.getElementById('restaurant-import-ai');
  let appliedValues = new Map();
  const fields = {
    name: ['店名'],
    area: ['エリア'],
    genre: ['ジャンル'],
    genreDetail: ['ジャンル詳細', 'genre_detail'],
    station: ['最寄り駅'],
    walk: ['徒歩時間', '駅からの徒歩時間'],
    lunch: ['ランチ予算'],
    dinner: ['ディナー予算'],
    hours: ['営業時間'],
    holiday: ['定休日'],
    address: ['住所'],
    tabelogUrl: ['食べログのURL', 'tabelog_url'],
    tabelogRating: ['食べログの評価点', 'tabelog_rating'],
  };
  const example = Object.fromEntries(Object.entries(fields).map(([key, [label]]) => {
    const value = key === 'tabelogRating' ? 3.65 : { walk: 5, lunch: 1500, dinner: 3500 }[key];
    return [key, value ?? label];
  }));
  const prompt = [
    '次の店舗情報を、以下と同じキーを持つ1店舗分のJSONオブジェクトに整理してください。',
    '確認できなかった項目は推測せず null にしてください。walk は最寄り駅からの徒歩分数、lunch と dinner は1人あたりの予算（円）を整数で、tabelogRating は0〜5の数値で小数第2位までにしてください。予算が範囲で単一額を決められないときも null にしてください。tabelogUrl は食べログの店舗ページのURLにしてください。',
    '以下の値は形式の例です。回答は説明やコードフェンスを付けず、JSONだけを返してください。',
    JSON.stringify(example, null, 2),
    '対象店舗・参考情報：',
  ].join('\n\n');

  function applyJson() {
    message.classList.remove('error');
    try {
      const text = jsonInput.value.trim();
      if (!text) throw new Error('店舗情報のJSONを貼り付けてください。');
      const fenced = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i);
      const data = JSON.parse(fenced ? fenced[1] : text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('1店舗分のJSONオブジェクトを貼り付けてください。');
      }

      let recognized = false;
      const values = Object.entries(fields).map(([key, aliases]) => {
        const source = [key, ...aliases].find((candidate) => Object.hasOwn(data, candidate));
        if (source === undefined) return key === 'tabelogUrl' ? null : [key, ''];
        recognized = true;
        const value = data[source];
        if (value == null || (typeof value === 'string' && !value.trim())) return [key, ''];

        const input = form.elements.namedItem(key);
        const expected = input.type === 'number' ? ['number', 'string'] : ['string'];
        if (!expected.includes(typeof value)) throw new Error(aliases[0] + 'の形式を確認してください。');
        const valueText = String(value).trim();
        const probe = input.cloneNode();
        probe.value = valueText;
        if (!probe.value || !probe.validity.valid || (key === 'tabelogUrl' && !/^https?:\/\//i.test(valueText))) {
          throw new Error(aliases[0] + 'の形式や範囲を確認してください。');
        }
        return [key, valueText];
      }).filter(Boolean);
      if (!recognized) throw new Error('店舗情報の項目が見つかりません。ChatGPT用プロンプトのキーを使用してください。');

      for (const [key, value] of values) {
        const input = form.elements.namedItem(key);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      appliedValues = new Map(values.filter(([, value]) => value));
      message.textContent = 'フォームに反映しました。内容を確認してから登録してください。';
    } catch (error) {
      message.classList.add('error');
      message.textContent = error instanceof SyntaxError ? 'JSONを読み取れませんでした。形式を確認してください。' : error.message;
    }
  }

  document.getElementById('apply-restaurant-json').addEventListener('click', applyJson);
  jsonInput.addEventListener('input', (event) => {
    if (event.inputType === 'insertFromPaste') applyJson();
  });
  document.getElementById('copy-import-prompt').addEventListener('click', async () => {
    message.classList.remove('error');
    try {
      await navigator.clipboard.writeText(prompt);
      manualPrompt.hidden = true;
      message.textContent = 'ChatGPT用プロンプトをコピーしました。';
    } catch {
      promptText.value = prompt;
      manualPrompt.hidden = false;
      promptText.focus();
      promptText.select();
      message.textContent = '自動でコピーできませんでした。表示されたプロンプトを選択してコピーしてください。';
    }
  });
  form.addEventListener('reset', () => { appliedValues.clear(); });
  return {
    aiFields() {
      return ai.checked
        ? [...appliedValues].filter(([key, value]) => value === form.elements.namedItem(key).value.trim()).map(([key]) => key)
        : [];
    },
  };
})();
