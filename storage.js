window.restaurantStore = (() => {
  const columnNames = {
    name: 'name', rating: 'rating', tabelogRating: 'tabelog_rating', tabelogUrl: 'tabelog_url',
    area: 'area', genre: 'genre', station: 'station', walk: 'walk',
    lunch: 'lunch', dinner: 'dinner', noise: 'noise', scenes: 'scenes',
    hours: 'hours', holiday: 'holiday', address: 'address', notes: 'notes', status: 'status',
    actualCost: 'actual_cost', visitPeriod: 'visit_period',
    genreDetail: 'genre_detail', museDetails: 'muse_details',
    latitude: 'latitude', longitude: 'longitude',
  };
  const numberFields = new Set(['rating', 'tabelogRating', 'walk', 'lunch', 'dinner', 'noise', 'actualCost', 'latitude', 'longitude']);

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

  function fromRow(row) {
    const { created_at, updated_at, tabelog_rating, tabelog_url, actual_cost, visit_period, genre_detail, muse_details, needs_enrichment, ...restaurant } = row;
    return {
      ...restaurant,
      createdAt: Date.parse(created_at),
      updatedAt: updated_at,
      rating: row.rating == null ? null : Number(row.rating),
      tabelogRating: tabelog_rating == null ? null : Number(tabelog_rating),
      tabelogUrl: tabelog_url,
      actualCost: actual_cost == null ? null : Number(actual_cost),
      visitPeriod: visit_period ?? null,
      genreDetail: genre_detail ?? null,
      museDetails: muse_details ?? null,
      needsEnrichment: needs_enrichment,
      latitude: row.latitude == null ? null : Number(row.latitude),
      longitude: row.longitude == null ? null : Number(row.longitude),
      coordinateSource: row.coordinate_source ?? null,
      coordinatePrecision: row.coordinate_precision ?? null,
      coordinateAcquiredAt: row.coordinate_acquired_at ?? null,
    };
  }

  function fieldValue(field, value) {
    if (field === 'scenes') return [...new Set(value ?? [])];
    if (value == null || value === '') return null;
    if (numberFields.has(field)) return Number(value);
    return typeof value === 'string' ? value.trim() || null : value;
  }

  function changedFields(previous, restaurant) {
    return Object.keys(columnNames).filter((field) => {
      if (!Object.hasOwn(restaurant, field)) return false;
      const current = fieldValue(field, previous[field]);
      const changed = fieldValue(field, restaurant[field]);
      if (field === 'scenes') return current.length !== changed.length || changed.some((scene) => !current.includes(scene));
      return JSON.stringify(current) !== JSON.stringify(changed);
    });
  }

  function toRow(restaurant, fields) {
    return Object.fromEntries(fields.map((field) => [columnNames[field], fieldValue(field, restaurant[field])]));
  }

  // Require one returned row. An RLS-filtered update or delete can return zero rows.
  async function changedRow(request) {
    const rows = await result(request);
    if (rows.length !== 1) throw Object.assign(new Error('The restaurant was not changed'), { code: 'RESTAURANT_NOT_CHANGED' });
    return rows[0];
  }

  return {
    changedFields,

    async createDraft(url) {
      const supabase = await client();
      return fromRow(await result(supabase.rpc('create_restaurant_draft', { p_url: url }).single()));
    },

    async enrich(id, url, fields) {
      const supabase = await client();
      return await result(supabase.rpc('enrich_restaurant', { p_id: id, p_url: url, p_fields: fields }));
    },

    async applyCoordinateReview(candidates) {
      const supabase = await client();
      return await result(supabase.rpc('apply_restaurant_coordinate_review', { p_candidates: candidates }));
    },

    async canEdit() {
      const supabase = await client();
      const request = supabase.schema('public').rpc('can_edit_restaurants')
        .abortSignal(AbortSignal.timeout(10000));
      return (await result(request)) === true;
    },

    async load() {
      const supabase = await client();
      const restaurants = [];
      const pageSize = 100;
      let afterId = null;
      while (true) {
        const page = supabase.from('restaurants').select().order('id').limit(pageSize);
        const rows = await result(afterId ? page.gt('id', afterId) : page);
        if (!rows.length) return restaurants;
        restaurants.push(...rows.map(fromRow));
        afterId = rows.at(-1).id;
      }
    },

    async create(restaurant) {
      const supabase = await client();
      const fields = changedFields({}, restaurant);
      return fromRow(await changedRow(supabase.from('restaurants').insert(toRow(restaurant, fields)).select()));
    },

    async update(previous, restaurant) {
      const fields = changedFields(previous, restaurant);
      if (!fields.length) return previous;
      const supabase = await client();
      const request = supabase.from('restaurants').update(toRow(restaurant, fields))
        .eq('id', previous.id).eq('updated_at', previous.updatedAt).select();
      return fromRow(await changedRow(request));
    },

    async remove(restaurant) {
      const supabase = await client();
      const request = supabase.from('restaurants').delete()
        .eq('id', restaurant.id).eq('updated_at', restaurant.updatedAt).select('id');
      return (await changedRow(request)).id;
    },
  };
})();
