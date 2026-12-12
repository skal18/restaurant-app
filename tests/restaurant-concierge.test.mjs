import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../supabase/functions/restaurant-concierge/handler.mjs';

const userId = '11111111-1111-1111-1111-111111111111';
const restaurantId = '22222222-2222-2222-2222-222222222222';
const env = {
  SUPABASE_URL: 'https://supabase.invalid', SUPABASE_ANON_KEY: 'test-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service', GEMINI_API_KEY: 'test-gemini', GEMINI_FREE_TIER_CONFIRMED: 'true',
};

function setup({ auth = {}, status = 200, config = {}, reserve = 'reserved', answer, restaurants } = {}) {
  const calls = [];
  const mock = async (url, options) => {
    const uri = new URL(url);
    const path = uri.pathname;
    const body = options.body && JSON.parse(options.body);
    calls.push({ path, headers: options.headers, body });
    if (path === '/auth/v1/user') {
      if (options.headers.Authorization !== 'Bearer test-user') return Response.json({}, { status: 401 });
      return Response.json({ id: userId, role: 'authenticated', ...auth });
    }
    if (path.endsWith('/restaurants')) {
      if (uri.searchParams.has('id')) return Response.json([]);
      return Response.json(restaurants ?? [{ id: restaurantId, name: '登録済みのお店', lunch: 1300, notes: 'private-notes',
        area: '神楽坂', holiday: '本人 contact@example.com', user_id: userId, visited_on: '2026-12-01' }]);
    }
    if (path.endsWith('/restaurant_rating_summaries')) return Response.json([{ restaurant_id: restaurantId, average_rating: 4.4, rating_count: 2 }]);
    if (path.endsWith('/restaurant_shared_reviews')) return Response.json([
      { actual_cost: 1800, visit_period: 'lunch', notes: 'shared-notes', display_name: 'user-name' },
      { actual_cost: 2400, visit_period: 'lunch' },
    ]);
    if (path.endsWith('/reserve_concierge_request')) return Response.json({
      code: reserve, userRemaining: 49, retryAfterSeconds: 37, resetAt: '2026-12-12T08:00:00Z',
    });
    if (uri.hostname !== 'generativelanguage.googleapis.com') throw new Error('Unexpected request: ' + path);
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      recommendations: answer ?? [
        { restaurantId: 999, reason: '未登録', match: '高い' },
        { restaurantId: 1, reason: '予算に合います', match: '高い', lunch: 1 },
      ],
    }) }] } }] }, { status });
  };
  const handle = createHandler((name) => ({ ...env, ...config })[name], mock);
  return { calls, handle, request: (body = { consent: true, turns: [{}] }, token = 'test-user') => handle(
    new Request('https://edge.invalid', { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {},
      body: JSON.stringify(body) }),
  ) };
}

test('only authenticated, non-anonymous Supabase users can use the function', async () => {
  const normal = setup();
  assert.equal((await normal.request(undefined, '')).status, 401);
  assert.equal(normal.calls.length, 0);
  assert.equal((await normal.request(undefined, 'wrong')).status, 401);
  assert.equal(normal.calls.length, 1);
  const anonymous = setup({ auth: { is_anonymous: true } });
  assert.equal((await anonymous.request()).status, 401);
  assert.equal(anonymous.calls.length, 1);
});

test('requires consent and bounds request size, consultation history and inputs', async () => {
  const { request, calls } = setup();
  for (const body of [{ turns: [{}] }, { consent: true, turns: Array(5).fill({}) },
    { consent: true, turns: [{ other: '長'.repeat(501) }] }, { consent: true, turns: [{ budget: -1 }] },
    { consent: true, turns: [{}], ignored: 'a'.repeat(14000) }]) {
    assert.equal((await request(body)).status, 400);
  }
  assert(calls.every(({ path }) => path === '/auth/v1/user'));
});

test('projects only anonymous facts and accepts only candidate IDs, with DB prices and ratings', async () => {
  const { request, calls } = setup();
  const result = await request({ consent: true, turns: [{ location: '神楽坂' },
    { meal: 'ランチ', other: '子連れ contact@example.com ' + userId + ' 2026-12-01' }] });
  assert.equal(result.status, 200);
  const { recommendations, userRemaining, userLimit } = await result.json();
  assert.equal(userRemaining, 49);
  assert.equal(userLimit, 50);
  assert.equal(recommendations.length, 1);
  const [row] = recommendations;
  assert.equal(row.id, restaurantId);
  assert.equal(row.lunch, 1300);
  assert.equal(row.averageRating, 4.4);
  assert.deepEqual(row.sharedCosts.lunch, { min: 1800, max: 2400, count: 2 });
  const reservation = calls.at(-2);
  assert.equal(reservation.headers.Authorization, 'Bearer test-service');
  assert.deepEqual(reservation.body, { p_user_id: userId, p_user_limit: 50, p_total_limit: 300 });
  assert(calls.slice(0, -2).every(({ headers }) => headers.Authorization === 'Bearer test-user'));
  const gemini = calls.at(-1);
  assert.match(gemini.path, /gemini-3\.1-flash-lite:generateContent$/);
  const input = JSON.parse(gemini.body.contents[0].parts[0].text);
  assert.equal(input.turns[1].meal, 'ランチ');
  assert.equal(input.listedRestaurants[0].restaurantId, 1);
  assert.doesNotMatch(JSON.stringify(gemini.body), /private-notes|shared-notes|user-name|test-service|contact@example\.com|2026-12-01|11111111-|22222222-/);
  assert.equal(gemini.body.generationConfig.maxOutputTokens, 1200);
  assert(!('tools' in gemini.body));
});

test('denied limits never call Gemini and deployment must confirm free status', async () => {
  for (const code of ['daily_user', 'daily_total', 'minute_total']) {
    const { request, calls } = setup({ reserve: code, config: { GEMINI_USER_DAILY_LIMIT: '3', GEMINI_TOTAL_DAILY_LIMIT: '500' } });
    const result = await request();
    assert.equal(result.status, 429);
    const body = await result.json();
    assert.equal(body.code, code);
    if (code === 'minute_total') {
      assert.equal(body.retryAfterSeconds, 37);
      assert.equal(result.headers.get('Retry-After'), '37');
    }
    assert.equal(calls.at(-1).body.p_user_limit, 3);
    assert.equal(calls.at(-1).body.p_total_limit, 300);
  }
  const disabled = setup({ config: { GEMINI_FREE_TIER_CONFIRMED: '' } });
  assert.equal((await disabled.request()).status, 503);
  assert.equal(disabled.calls.length, 1);
});

test('bounds Gemini payload bytes and validates IDs against the candidates actually sent', async () => {
  const long = '店'.repeat(130);
  const restaurants = Array.from({ length: 12 }, (_, index) => ({
    id: String(index + 1), name: long, area: long, genre: long, genre_detail: long,
    station: long, hours: long, holiday: long,
  }));
  const { request, calls } = setup({ restaurants, answer: [{ restaurantId: 12, reason: '省いた候補', match: '高い' }] });
  const turn = { location: '駅'.repeat(120), genre: '食'.repeat(120), other: '文'.repeat(500) };
  const response = await request({ consent: true, turns: Array(4).fill(turn) });
  assert.equal((await response.json()).code, 'answer');
  const payload = calls.at(-1).body;
  assert(Buffer.byteLength(JSON.stringify(payload)) <= 14000);
  const input = JSON.parse(payload.contents[0].parts[0].text);
  assert(input.listedRestaurants.length < 12);
  assert(input.listedRestaurants.length > 0);
});

test('reports provider limits, errors and unusable responses', async () => {
  for (const [options, code] of [[{ status: 429 }, 'provider_quota'], [{ status: 500 }, 'provider'],
    [{ answer: [{ restaurantId: 999, reason: '存在しない店', match: '高い' }] }, 'answer']]) {
    const { request } = setup(options);
    assert.equal((await (await request()).json()).code, code);
  }
  const { request } = setup({ answer: [] });
  assert.deepEqual((await (await request()).json()).recommendations, []);
});
