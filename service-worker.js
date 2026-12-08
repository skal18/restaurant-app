importScripts('./tabelog-url.js');

const appUrl = new URL('./', self.registration.scope);
const sharePath = new URL('share', appUrl).pathname;

// The worker never serves a cached copy of the application or its data.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

async function receiveShare(request) {
  const destination = new URL(appUrl);
  const payload = new URLSearchParams();
  try {
    const fields = await request.formData();
    for (const field of ['url', 'text', 'title']) {
      const value = fields.get(field);
      if (typeof value !== 'string') continue;
      // Android senders often embed the link in text instead of filling the URL field.
      const links = value.slice(0, 16384).matchAll(/https?:\/\/[^\s<>"'()\[\]{}、。！？，）］】」』]+/gi);
      for (const [link] of links) {
        const candidate = link.replace(/[.,;!?]+$/, '');
        if (candidate.length > 2048 || !tabelogShopKey(candidate)) continue;
        const url = new URL(candidate);
        url.search = '';
        url.hash = '';
        payload.set('shared-tabelog', url.href);
        break;
      }
      if (payload.has('shared-tabelog')) break;
    }
  } catch {
    // The regular page shows the invalid-share message for malformed payloads.
  }
  if (!payload.has('shared-tabelog')) payload.set('shared-tabelog', '');
  // A fragment keeps the shared URL out of the hosting provider's request logs.
  destination.hash = payload.toString();
  return Response.redirect(destination.href, 303);
}

const offlinePage = `<!doctype html>
<html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#121212"><title>Restaurant App</title>
<style>
:root { color-scheme: dark; font-family: system-ui, sans-serif; background: #121212; color: #f2efe9; }
main { max-width: 32rem; margin: 12vh auto; padding: 0 1.5rem; }
button { min-height: 44px; padding: 0 1rem; font: inherit; color: #19150f; background: #c9a66b; border: 0; border-radius: 7px; }
</style>
<main><h1>Restaurant App</h1><p>ページに接続できません。通信が戻ったら、もう一度お試しください。</p>
<button type="button" onclick="location.reload()">再読み込み</button></main></html>`;

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== appUrl.origin || !url.pathname.startsWith(appUrl.pathname)) return;
  if (request.method === 'POST' && request.mode === 'navigate' && url.pathname === sharePath) {
    event.respondWith(receiveShare(request));
  } else if (request.method === 'GET') {
    const response = fetch(request, { cache: 'no-store' });
    event.respondWith(request.mode === 'navigate' ? response.catch(() => new Response(offlinePage, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    })) : response);
  }
});
