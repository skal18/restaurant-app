window.restaurantStore = (() => {
  const columnNames = {
    name: 'name', tabelogRating: 'tabelog_rating', tabelogUrl: 'tabelog_url',
    area: 'area', genre: 'genre', station: 'station', walk: 'walk',
    lunch: 'lunch', dinner: 'dinner', noise: 'noise', scenes: 'scenes',
    hours: 'hours', holiday: 'holiday', address: 'address',
    genreDetail: 'genre_detail', museDetails: 'muse_details',
    latitude: 'latitude', longitude: 'longitude',
  };
  const numberFields = new Set(['tabelogRating', 'walk', 'lunch', 'dinner', 'noise', 'latitude', 'longitude']);
  const ownRecordColumns = 'restaurant_id,rating,notes,actual_cost,visit_period,visited_on,share_notes';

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
      tabelogRating: tabelog_rating == null ? null : Number(tabelog_rating),
      tabelogUrl: tabelog_url,
      genreDetail: genre_detail ?? null,
      museDetails: muse_details ?? null,
      needsEnrichment: needs_enrichment,
      latitude: row.latitude == null ? null : Number(row.latitude),
      longitude: row.longitude == null ? null : Number(row.longitude),
      coordinateSource: row.coordinate_source ?? null,
      coordinatePrecision: row.coordinate_precision ?? null,
      coordinateAcquiredAt: row.coordinate_acquired_at ?? null,
      coordinateDatasetFile: row.coordinate_dataset_file ?? null,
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

  async function loadOwnRecords(id, columns) {
    const supabase = await client();
    const records = new Map();
    let cursor;
    while (true) {
      const page = supabase.from('restaurant_user_records')
        .select(columns).eq('user_id', id).order('restaurant_id').limit(100);
      const rows = await result(cursor ? page.gt('restaurant_id', cursor) : page);
      for (const row of rows) records.set(row.restaurant_id, row);
      if (!rows.length) return records;
      cursor = rows.at(-1).restaurant_id;
    }
  }

  return {
    changedFields,

    async ownRestaurantRecords(id) {
      return await loadOwnRecords(id, ownRecordColumns);
    },

    async ownRestaurantRecord(id, userId) {
      const supabase = await client();
      return await result(supabase.from('restaurant_user_records').select(ownRecordColumns)
        .eq('restaurant_id', id).eq('user_id', userId).maybeSingle());
    },

    async conciergeOwnRatings(id) {
      return await loadOwnRecords(id, 'restaurant_id,rating');
    },

    async conciergeSharedReviews(id) {
      const supabase = await client();
      return await result(supabase.rpc('restaurant_shared_reviews', { p_id: id, p_offset: 0 })
        .select('rating,notes,actual_cost,visit_period').limit(2));
    },

    async askConcierge(account, turns) {
      const supabase = await client();
      const session = (await result(supabase.auth.getSession()))?.session;
      if (!session || session.user.id !== account) return { code: 'login' };
      const { data, error } = await supabase.functions.invoke('restaurant-concierge', {
        headers: { Authorization: 'Bearer ' + session.access_token },
        body: { turns, consent: true },
      });
      if (!error) return data;
      const response = error.context;
      if (response?.status === 401 || response?.status === 403) return { code: 'login' };
      if (response instanceof Response) {
        const body = await response.json().catch(() => null);
        if (body?.code) return body;
      }
      return { code: 'unavailable' };
    },

    async restaurantById(id) {
      const supabase = await client();
      const row = await result(supabase.from('restaurants').select().eq('id', id).maybeSingle());
      return row ? fromRow(row) : null;
    },

    async restaurantRatings(ids) {
      const supabase = await client();
      const ratings = new Map();
      for (let start = 0; start < ids.length; start += 100) {
        const rows = await result(supabase.rpc('restaurant_rating_summaries', { p_ids: ids.slice(start, start + 100) }));
        for (const row of rows) ratings.set(row.restaurant_id, row);
      }
      return ratings;
    },

    async sharedRestaurantReviews(id, offset) {
      const supabase = await client();
      return await result(supabase.rpc('restaurant_shared_reviews', { p_id: id, p_offset: offset }));
    },

    async saveRestaurantRecord(restaurantId, userId, record, hasRecord) {
      const supabase = await client();
      const table = supabase.from('restaurant_user_records');
      if (!hasRecord) {
        const { data, error } = await table
          .insert({ ...record, restaurant_id: restaurantId, user_id: userId, status: 'visited' }).select().single();
        if (!error) return data;
        // Another tab may have created this record while the form was open.
        if (error.code !== '23505') throw error;
      }
      return await result(table.update(record).eq('restaurant_id', restaurantId).eq('user_id', userId).select().single());
    },

    async deleteRestaurantRecord(restaurantId, userId) {
      const supabase = await client();
      const rows = await result(supabase.from('restaurant_user_records').delete()
        .eq('restaurant_id', restaurantId).eq('user_id', userId).select('restaurant_id'));
      if (rows.length !== 1) throw new Error('The record was not deleted');
    },

    async createDraft(url) {
      const supabase = await client();
      return fromRow(await result(supabase.rpc('create_restaurant_draft', { p_url: url }).single()));
    },

    async enrich(id, url, fields, aiAssisted = false) {
      const supabase = await client();
      const action = aiAssisted ? 'enrich_restaurant_from_ai' : 'enrich_restaurant';
      return await result(supabase.rpc(action, { p_id: id, p_url: url, p_fields: fields }));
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

    async profileName(id) {
      const supabase = await client();
      const row = await result(supabase.from('restaurant_user_profiles').select('display_name').eq('user_id', id).maybeSingle());
      return row?.display_name ?? '';
    },

    async saveProfileName(id, name) {
      const supabase = await client();
      const row = await result(supabase.from('restaurant_user_profiles')
        .upsert({ user_id: id, display_name: name }, { onConflict: 'user_id' }).select('display_name').single());
      return row.display_name;
    },

    async loadActivity(restaurants) {
      if (!restaurants.length) return;
      try {
        const supabase = await client();
        for (let start = 0; start < restaurants.length; start += 100) {
          const page = restaurants.slice(start, start + 100);
          const data = await result(supabase.rpc('restaurant_activity_summaries', { p_ids: page.map((row) => row.id) }));
          const summaries = new Map(data.map((row) => [row.restaurant_id, row]));
          for (const restaurant of page) restaurant.activity = summaries.get(restaurant.id) ?? null;
        }
      } catch {
        // An app can still read and edit stores before the activity migration or during a lookup failure.
      }
    },

    async history(id, before) {
      const supabase = await client();
      return await result(supabase.rpc('restaurant_edit_history', { p_id: id, p_before: before }));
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

    async create(restaurant, aiFields = []) {
      const supabase = await client();
      const fields = changedFields({}, restaurant);
      const record = toRow(restaurant, fields);
      if (aiFields.length) {
        return fromRow(await result(supabase.rpc('create_restaurant_from_ai', {
          p_record: record, p_ai_fields: aiFields.map((field) => columnNames[field]),
        }).single()));
      }
      return fromRow(await changedRow(supabase.from('restaurants').insert(record).select()));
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
