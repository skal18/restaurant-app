(() => {
  const projectUrl = 'https://lskxjxpkdjyfbpwmjojw.supabase.co';
  const publishableKey = 'sb_publishable_DuIvfwAPqf5Lso2_bcVIeg_p6EhPdxr';

  function initializeClient() {
    window.restaurantSupabase = window.supabase.createClient(projectUrl, publishableKey, {
      auth: {
        flowType: 'implicit',
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    });
    return window.restaurantSupabase;
  }

  window.createRestaurantPasswordAuth = () => window.supabase.createClient(projectUrl, publishableKey, {
    auth: {
      flowType: 'implicit',
      storageKey: 'restaurant-password-link',
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  }).auth;

  // The CDN loads independently of the local restaurant app.
  const sdk = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    script.addEventListener('load', resolve, { once: true });
    script.addEventListener('error', reject, { once: true });
    document.head.append(script);
  });
  window.restaurantSupabaseReady = sdk.then(initializeClient).catch(() => null);
})();
