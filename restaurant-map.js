const restaurantMap = (() => {
  const get = (id) => document.getElementById(id);
  const region = get('restaurant-map-view');
  const listButton = get('show-list');
  const mapButton = get('show-map');
  const locateButton = get('map-locate');
  const retryButton = get('map-retry');
  const status = get('map-status');
  const mapContainer = get('restaurant-map');
  const preview = get('map-preview');
  const libUrl = 'https://unpkg.com/maplibre-gl@6.21.0/dist/maplibre-gl';
  const style = 'https://tiles.openfreemap.org/styles/dark';
  const defaultCenter = [138, 36.5];
  const pins = new Map();
  let maplibre;
  let stylesReady;
  let map;
  let ready = false;
  let initializing = false;
  let filtered = [];
  let boundsKey = '';
  let selected;
  let location;
  let locationPin;
  let locating = false;

  function loadStyles() {
    if (stylesReady) return stylesReady;
    stylesReady = new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = libUrl + '.css';
      link.onload = resolve;
      link.onerror = () => {
        link.remove();
        reject(new Error('MapLibre CSS could not be loaded'));
      };
      document.head.append(link);
    }).catch((error) => {
      stylesReady = undefined;
      throw error;
    });
    return stylesReady;
  }

  function position(restaurant) {
    return [restaurant.longitude, restaurant.latitude];
  }

  // The map uses Web Mercator. Keep original coordinates for distance calculations.
  function mapPoint([longitude, latitude]) {
    return [longitude, Math.max(-85.051129, Math.min(85.051129, latitude))];
  }

  function showDistance() {
    if (!selected) return;
    const { restaurant, distance } = selected;
    distance.hidden = !location;
    if (!location) return;
    const metres = maplibre.LngLat.convert(location).distanceTo(maplibre.LngLat.convert(position(restaurant)));
    distance.textContent = '現在地から直線で ' + (metres < 1000
      ? Math.round(metres) + ' m'
      : (metres / 1000).toLocaleString('ja-JP', { maximumFractionDigits: 1 }) + ' km');
  }

  function closePreview(restoreFocus = false) {
    if (!selected) return;
    const { button } = selected;
    button.setAttribute('aria-expanded', 'false');
    selected = null;
    preview.hidden = true;
    preview.replaceChildren();
    if (!region.hidden) map.resize();
    if (restoreFocus) button.focus({ preventScroll: true });
  }

  function showRestaurant(restaurant, button) {
    if (selected?.restaurant.id === restaurant.id) {
      closePreview(true);
      return;
    }
    selected?.button.setAttribute('aria-expanded', 'false');
    const content = element('article', undefined, 'map-card');
    const cover = element('div', undefined, 'map-card-cover');
    photos.addCover(cover, restaurant);
    const body = element('div', undefined, 'map-card-body');
    const title = element('div', undefined, 'restaurant-title-row');
    title.append(element('h3', restaurantTitle(restaurant)));
    restaurantReviews.addRating(title, restaurant.id);
    const budgets = [
      restaurant.lunch == null ? null : 'ランチ ' + yen.format(restaurant.lunch),
      restaurant.dinner == null ? null : 'ディナー ' + yen.format(restaurant.dinner),
    ].filter(Boolean);
    const distance = element('p', undefined, 'map-note');
    const close = element('button', '×', 'map-card-close');
    close.type = 'button';
    close.setAttribute('aria-label', '店舗の概要を閉じる');
    close.addEventListener('click', () => closePreview(true));
    const details = element('button', '店舗詳細', 'secondary');
    details.type = 'button';
    details.setAttribute('aria-haspopup', 'dialog');
    details.addEventListener('click', () => openRestaurantDetails(restaurant));
    body.append(title);
    const referencePoint = isAddressReferencePoint(restaurant);
    if (referencePoint) {
      body.append(element('p', 'おおよその位置（住所の参照点）', 'map-note'));
    }
    body.append(element('p', budgets.join(' ／ ') || '予算未設定', 'map-note'), distance, details);
    const name = restaurant.name?.trim();
    const address = restaurant.address?.trim();
    const place = name && address ? `${name} ${address}` : '';
    const destination = referencePoint ? place : position(restaurant).reverse().join(',');
    if (destination) {
      const directions = element('a', 'Googleマップで経路 ↗');
      const url = new URL('https://www.google.com/maps/dir/');
      url.search = new URLSearchParams({ api: '1', destination });
      directions.href = url.href;
      directions.target = '_blank';
      directions.rel = 'noopener noreferrer';
      body.append(directions);
    }
    content.append(cover, body, close);
    selected = { restaurant, button, distance, title };
    button.setAttribute('aria-expanded', 'true');
    preview.replaceChildren(content);
    preview.hidden = false;
    map.resize();
    showDistance();
    details.focus({ preventScroll: true });
    preview.scrollIntoView({ block: 'nearest' });
  }

  function renderPins() {
    if (region.hidden || !ready) return;
    const visible = new Map(filtered.map((restaurant) => [restaurant.id, restaurant]));
    for (const [id, { marker, restaurant, visitStatus }] of pins) {
      if (visible.get(id) === restaurant && restaurantReviews.record(id)?.status === visitStatus) continue;
      if (selected?.restaurant.id === id) closePreview();
      marker.remove();
      pins.delete(id);
    }
    for (const [id, restaurant] of visible) {
      if (pins.has(id)) continue;
      const visitStatus = restaurantReviews.record(id)?.status;
      const visited = visitStatus === 'visited';
      const color = visitStatus ? (visited ? 'map-visited' : 'map-wishlist') : 'map-untracked';
      const visitLabel = visitStatus ? (visited ? '、訪問済み' : '、行きたい') : '';
      const button = element('button', undefined, 'map-pin ' + color);
      button.type = 'button';
      button.setAttribute('aria-label', restaurantTitle(restaurant) + visitLabel);
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-controls', 'map-preview');
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        showRestaurant(restaurant, button);
      });
      const marker = new maplibre.Marker({ element: button, anchor: 'bottom' })
        .setLngLat(mapPoint(position(restaurant))).addTo(map);
      pins.set(id, { marker, restaurant, visitStatus });
    }
    if (selected) {
      selected.title.querySelector('.personal-rating')?.remove();
      restaurantReviews.addRating(selected.title, selected.restaurant.id);
    }
    const points = filtered.map(position);
    const nextBounds = points.map(String).sort().join(';');
    if (nextBounds === boundsKey) return;
    boundsKey = nextBounds;
    if (!points.length) return;
    const bounds = new maplibre.LngLatBounds();
    for (const point of points) bounds.extend(mapPoint(point));
    map.fitBounds(bounds, { padding: 48, maxZoom: 14, duration: 0 });
  }

  function update(restaurants, loaded) {
    filtered = restaurants.filter(({ latitude, longitude }) => Number.isFinite(latitude) && Number.isFinite(longitude)
      && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180);
    get('map-coordinate-attribution').hidden = !filtered.some((restaurant) => restaurant.coordinateSource === 'address_base_registry');
    get('map-gsi-attribution').hidden = !filtered.some((restaurant) => restaurant.coordinateSource === 'gsi_residential_address');
    get('map-mlit-attribution').hidden = !filtered.some((restaurant) => restaurant.coordinateSource === 'mlit_block_location_reference');
    const missing = restaurants.length - filtered.length;
    get('map-result-count').textContent = loaded
      ? '地図に表示 ' + filtered.length + '件' + (missing ? ' · 座標未設定 ' + missing + '件' : '')
      : '';
    renderPins();
  }

  function showMapError() {
    status.textContent = '地図を読み込めませんでした。通信環境やブラウザーの設定を確認してください。';
    retryButton.hidden = false;
    locateButton.disabled = !ready || locating;
  }

  async function initialize() {
    if (initializing) return;
    initializing = true;
    retryButton.hidden = true;
    status.textContent = '地図を読み込み中…';
    try {
      [maplibre] = await Promise.all([import(libUrl + '.mjs'), loadStyles()]);
      if (region.hidden) return;
      map?.remove();
      map = new maplibre.Map({
        container: mapContainer, style, center: defaultCenter, zoom: 4.5,
        cooperativeGestures: true, attributionControl: { compact: false },
        locale: { 'NavigationControl.ZoomIn': '拡大', 'NavigationControl.ZoomOut': '縮小' },
      });
      map.addControl(new maplibre.NavigationControl({ showCompass: false }), 'top-right');
      map.on('error', () => { if (!ready) showMapError(); });
      map.once('load', () => {
        ready = true;
        retryButton.hidden = true;
        locateButton.disabled = false;
        status.textContent = '';
        renderPins();
      });
    } catch {
      showMapError();
    } finally {
      initializing = false;
    }
  }

  function setView(showMap) {
    region.hidden = !showMap;
    get('restaurant-list-view').hidden = showMap;
    listButton.setAttribute('aria-pressed', String(!showMap));
    mapButton.setAttribute('aria-pressed', String(showMap));
    if (!showMap) {
      closePreview();
    } else if (map) {
      map.resize();
      boundsKey = '';
      renderPins();
    } else {
      void initialize();
    }
  }

  function locate() {
    if (!ready || locating) return;
    if (!navigator.geolocation) {
      status.textContent = 'このブラウザーでは現在地を利用できません。';
      return;
    }
    locating = true;
    locateButton.disabled = true;
    status.textContent = '現在地を取得中…';
    function finish(message) {
      locating = false;
      locateButton.disabled = false;
      status.textContent = message;
    }
    // Request position only in response to this button. Keep it in memory.
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      location = [coords.longitude, coords.latitude];
      const point = mapPoint(location);
      if (!locationPin) {
        const dot = element('span', undefined, 'map-location-dot');
        dot.setAttribute('role', 'img');
        dot.setAttribute('aria-label', '現在地');
        locationPin = new maplibre.Marker({ element: dot }).setLngLat(point).addTo(map);
      } else {
        locationPin.setLngLat(point);
      }
      if (!region.hidden) map.jumpTo({ center: point, zoom: Math.max(map.getZoom(), 13) });
      showDistance();
      finish('現在地を表示しました。');
    }, (error) => {
      finish(error.code === 1 ? '現在地を表示するには位置情報の許可が必要です。' : '現在地を取得できませんでした。');
    }, { timeout: 10000, maximumAge: 60000 });
  }

  listButton.addEventListener('click', () => setView(false));
  mapButton.addEventListener('click', () => setView(true));
  locateButton.addEventListener('click', locate);
  retryButton.addEventListener('click', initialize);
  preview.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePreview(true);
  });
  return { update };
})();
