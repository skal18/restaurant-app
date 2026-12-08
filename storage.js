window.restaurantStore = (() => {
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
    const { created_at, updated_at, tabelog_rating, tabelog_url, actual_cost, visit_period, ...restaurant } = row;
    return {
      ...restaurant,
      createdAt: Date.parse(created_at),
      updatedAt: updated_at,
      rating: row.rating == null ? null : Number(row.rating),
      tabelogRating: tabelog_rating == null ? null : Number(tabelog_rating),
      tabelogUrl: tabelog_url,
      actualCost: actual_cost == null ? null : Number(actual_cost),
      visitPeriod: visit_period ?? null,
    };
  }

  function toRow(restaurant, previous) {
    const { tabelogRating, tabelogUrl, actualCost, visitPeriod, ...fields } = restaurant;
    const row = { ...fields, tabelog_rating: tabelogRating, tabelog_url: tabelogUrl || null };
    // Omit unused visit fields so existing saves also work before the migration.
    if (actualCost != null || previous?.actualCost != null) row.actual_cost = actualCost;
    if (visitPeriod || previous?.visitPeriod) row.visit_period = visitPeriod || null;
    return row;
  }

  // Require one returned row. An RLS-filtered update or delete can return zero rows.
  async function changedRow(request) {
    const rows = await result(request);
    if (rows.length !== 1) throw new Error('The restaurant was not changed');
    return rows[0];
  }

  return {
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
      return fromRow(await changedRow(supabase.from('restaurants').insert(toRow(restaurant)).select()));
    },

    async update(previous, restaurant) {
      const supabase = await client();
      const request = supabase.from('restaurants').update(toRow(restaurant, previous))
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
