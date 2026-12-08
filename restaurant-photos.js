window.restaurantPhotos = (() => {
  const bucket = 'restaurant-photos';
  const maxPhotos = 10;
  const maxSourceBytes = 20 * 1024 * 1024;
  const maxStoredBytes = 2 * 1024 * 1024;
  const get = (id) => document.getElementById(id);
  const picker = get('restaurant-photo-files');
  const preview = get('restaurant-photo-preview');
  const message = get('restaurant-photo-message');
  const cleanupMessage = get('photo-cleanup-status');
  const viewer = get('restaurant-photo-viewer');
  const viewerImage = get('photo-viewer-image');
  const viewerStatus = get('photo-viewer-status');
  const signedUrls = new Map();
  let available = false;
  let items = [];
  let originalPaths = [];
  let processing = false;
  let editorVersion = 0;
  let cleanupInProgress;
  let viewerVersion = 0;

  async function client() {
    const supabase = await window.restaurantSupabaseReady;
    if (!supabase) throw new Error('Supabase is unavailable');
    return supabase;
  }

  async function result(request) {
    const { data, error } = await request;
    if (error) throw error;
    return data;
  }

  async function load(restaurants) {
    try {
      const supabase = await client();
      const rows = new Map(restaurants.map((restaurant) => [restaurant.id, []]));
      let after = null;
      while (true) {
        let page = supabase.from('restaurant_photos').select('restaurant_id,object_path,position').order('object_path').limit(100);
        if (after) page = page.gt('object_path', after);
        const photos = await result(page);
        if (!photos.length) break;
        for (const photo of photos) rows.get(photo.restaurant_id)?.push(photo);
        after = photos.at(-1).object_path;
      }
      for (const restaurant of restaurants) {
        restaurant.photoPaths = rows.get(restaurant.id).sort((a, b) => a.position - b.position).map((photo) => photo.object_path);
      }
      available = true;
    } catch {
      available = false;
    }
  }

  async function photoUrl(path) {
    const cached = signedUrls.get(path);
    if (cached && cached.expiry > Date.now()) return cached.promise;
    const promise = client().then(async (supabase) => {
      const data = await result(supabase.storage.from(bucket).createSignedUrl(path, 1800));
      return data.signedUrl;
    });
    signedUrls.set(path, { expiry: Date.now() + 25 * 60 * 1000, promise });
    promise.catch(() => {
      if (signedUrls.get(path)?.promise === promise) signedUrls.delete(path);
    });
    return promise;
  }

  async function displayImage(image, path, onError, afterLoad) {
    try {
      image.onerror = onError;
      image.onload = afterLoad;
      image.src = await photoUrl(path);
    } catch {
      onError?.();
    }
  }

  async function zoom(path, name, position) {
    const request = ++viewerVersion;
    viewerImage.hidden = true;
    viewerImage.removeAttribute('src');
    viewerImage.alt = name + 'の写真 ' + position;
    get('photo-viewer-title').textContent = viewerImage.alt;
    viewerStatus.textContent = '写真を読み込み中…';
    viewer.showModal();
    const fail = () => {
      if (request === viewerVersion) viewerStatus.textContent = '写真を読み込めませんでした。';
    };
    try {
      const url = await photoUrl(path);
      if (request !== viewerVersion) return;
      viewerImage.onerror = fail;
      viewerImage.onload = () => {
        if (request !== viewerVersion) return;
        viewerStatus.textContent = '';
        viewerImage.hidden = false;
      };
      viewerImage.src = url;
    } catch {
      fail();
    }
  }

  viewer.addEventListener('close', () => {
    viewerVersion++;
    viewerImage.removeAttribute('src');
  });

  function addCover(card, restaurant) {
    const placeholder = document.createElement('span');
    placeholder.className = 'photo-placeholder';
    placeholder.textContent = '写真なし';
    card.append(placeholder);
    const path = restaurant.photoPaths?.[0];
    if (!path) return;
    const image = document.createElement('img');
    image.className = 'photo-cover';
    image.alt = (restaurant.name || '店名未設定') + 'の代表写真';
    image.hidden = true;
    card.append(image);
    placeholder.textContent = '写真を読み込み中';
    void displayImage(image, path, () => {
      image.hidden = true;
      placeholder.hidden = false;
      placeholder.textContent = '写真を読み込めませんでした';
    }, () => {
      image.hidden = false;
      placeholder.hidden = true;
    });
  }

  function addGallery(card, restaurant) {
    if (!restaurant.photoPaths?.length) return;
    const list = document.createElement('ul');
    list.className = 'photo-thumbnails detail-gallery';
    list.setAttribute('aria-label', '店舗の写真');
    restaurant.photoPaths.forEach((path, index) => {
      const item = document.createElement('li');
      const action = document.createElement('button');
      action.type = 'button';
      const image = document.createElement('img');
      image.alt = '写真 ' + (index + 1) + ' を拡大';
      if (index) image.loading = 'lazy';
      action.addEventListener('click', () => void zoom(path, restaurant.name || '店名未設定', index + 1));
      action.append(image);
      item.append(action);
      list.append(item);
      void displayImage(image, path, () => { image.alt = '写真を読み込めませんでした'; });
    });
    card.append(list);
  }

  function reset() {
    editorVersion++;
    processing = false;
    for (const item of items) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    items = [];
    originalPaths = [];
    preview.replaceChildren();
    picker.value = '';
    picker.disabled = !available;
    message.textContent = available ? '' : '写真管理を利用できません。Supabaseの写真設定と接続を確認してください。';
  }

  function open(paths = []) {
    reset();
    originalPaths = [...paths];
    items = paths.map((path) => ({ path }));
    renderEditor();
  }

  function renderEditor() {
    picker.disabled = !available || processing || items.length >= maxPhotos;
    preview.replaceChildren(...items.map((item, index) => {
      const row = document.createElement('li');
      const image = document.createElement('img');
      image.alt = '写真 ' + (index + 1);
      if (item.previewUrl) image.src = item.previewUrl;
      else void displayImage(image, item.path, () => { image.alt = '写真を読み込めませんでした'; });
      const label = document.createElement('small');
      label.textContent = index === 0 ? '写真 1 · 代表写真' : '写真 ' + (index + 1);
      const actions = document.createElement('div');
      actions.className = 'actions';
      const action = (text, disabled, change) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = text;
        button.setAttribute('aria-label', '写真 ' + (index + 1) + ' ' + text);
        button.disabled = disabled || processing;
        button.addEventListener('click', () => { change(); renderEditor(); });
        actions.append(button);
      };
      const move = (position) => { items.splice(position, 0, items.splice(index, 1)[0]); };
      action('前へ', index === 0, () => move(index - 1));
      action('後ろへ', index === items.length - 1, () => move(index + 1));
      action('代表にする', index === 0, () => move(0));
      action('削除', false, () => {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        items.splice(index, 1);
      });
      row.append(image, label, actions);
      return row;
    }));
  }

  async function compress(file) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || !file.size || file.size > maxSourceBytes) {
      throw new Error('JPEG・PNG・WebP形式の20 MB以下の写真を選んでください。');
    }
    const objectUrl = URL.createObjectURL(file);
    try {
      const source = new Image();
      source.src = objectUrl;
      try { await source.decode(); }
      catch { throw new Error('画像を読み込めませんでした。'); }
      const scale = Math.min(1, 1600 / Math.max(source.naturalWidth, source.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const encode = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
      for (const quality of [0.82, 0.68, 0.52]) {
        let blob = await encode('image/webp', quality);
        if (blob?.type !== 'image/webp') blob = await encode('image/jpeg', quality);
        if (blob?.size && blob.size <= maxStoredBytes && ['image/webp', 'image/jpeg'].includes(blob.type)) return blob;
      }
      throw new Error('写真を2 MB以下に圧縮できませんでした。');
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    picker.value = '';
    if (!available || processing || !files.length) return;
    if (items.length + files.length > maxPhotos) {
      message.textContent = '写真は1店舗につき最大10枚です。';
      return;
    }
    const version = editorVersion;
    processing = true;
    message.textContent = '写真のプレビューを準備中…';
    renderEditor();
    const errors = [];
    for (const file of files) {
      try {
        const blob = await compress(file);
        if (version !== editorVersion) return;
        items.push({ blob, previewUrl: URL.createObjectURL(blob) });
      } catch (error) {
        errors.push(file.name + '：' + (error.message || '画像を読み込めませんでした。'));
      }
      if (version !== editorVersion) return;
    }
    processing = false;
    message.textContent = errors.join(' ');
    renderEditor();
  });

  function changes() {
    if (!available || (items.length === originalPaths.length
      && items.every((item, index) => item.path === originalPaths[index]))) return null;
    return { items: [...items], previous: [...originalPaths] };
  }

  function cleanup() {
    if (!available) return Promise.resolve();
    if (cleanupInProgress) return cleanupInProgress;
    cleanupInProgress = (async () => {
      const supabase = await client();
      let paths = await result(supabase.rpc('restaurant_photo_cleanup'));
      for (let batch = 0; paths.length && batch < 5; batch++) {
        await result(supabase.storage.from(bucket).remove(paths));
        paths = await result(supabase.rpc('restaurant_photo_cleanup', { p_finished: paths }));
      }
      cleanupMessage.textContent = paths.length ? '削除待ちの写真があります。接続中に再試行します。' : '';
    })().catch(() => {
      cleanupMessage.textContent = '不要な写真を削除できませんでした。編集ユーザーの接続中に再試行します。';
    }).finally(() => { cleanupInProgress = undefined; });
    return cleanupInProgress;
  }

  async function save(restaurantId, draft, progress) {
    const supabase = await client();
    const paths = [];
    const reserved = [];
    try {
      for (const [index, item] of draft.items.entries()) {
        if (item.path) {
          paths.push(item.path);
          continue;
        }
        progress.textContent = '写真をアップロード中… ' + (index + 1) + ' / ' + draft.items.length;
        const path = await result(supabase.rpc('reserve_restaurant_photo', {
          p_restaurant_id: restaurantId,
          p_extension: item.blob.type === 'image/webp' ? 'webp' : 'jpg',
        }));
        reserved.push(path);
        await result(supabase.storage.from(bucket).upload(path, item.blob, { contentType: item.blob.type, upsert: false }));
        paths.push(path);
      }
      progress.textContent = '写真の順番を保存中…';
      await result(supabase.rpc('replace_restaurant_photos', {
        p_restaurant_id: restaurantId, p_previous: draft.previous, p_paths: paths,
      }));
    } catch (failure) {
      if (reserved.length) {
        // A confirmed published path is no longer a reservation, so abandon cannot delete it.
        try { await result(supabase.rpc('restaurant_photo_cleanup', { p_abandon: reserved })); }
        catch { /* Unconfirmed reservations become eligible after their expiry. */ }
      }
      void cleanup();
      throw failure;
    }
    void cleanup();
    return paths;
  }

  return { load, addCover, addGallery, open, reset, changes, save, cleanup, isProcessing: () => processing };
})();
