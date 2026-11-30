import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { DrillHost } from './Drill.tsx';
import { AuthGate } from './Login.tsx';
import { applyLocale, initialLocale } from './i18n.ts';
import './styles.css';

// Saving it as the person's language happens once logged in (api.ts loadIdentity).
applyLocale(initialLocale, false);

// Where a visitor came from (UTM tags from a shared link, or the page that linked here): kept for
// 30 days in a first-party cookie, so the installation admin sees it when the person signs up.
try {
  const q = new URLSearchParams(window.location.search);
  const src: Record<string, string> = {};
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'ref'])
    if (q.get(k)) src[k] = String(q.get(k)).slice(0, 200);
  const ref = document.referrer;
  if (ref && !ref.startsWith(window.location.origin)) src['referrer'] = ref.slice(0, 300);
  if (Object.keys(src).length && !/(^|; )erp4_src=/.test(document.cookie)) {
    src['landing'] = window.location.pathname.slice(0, 100);
    document.cookie = `erp4_src=${encodeURIComponent(JSON.stringify(src))}; Path=/; Max-Age=2592000; SameSite=Lax${
      window.location.protocol === 'https:' ? '; Secure' : ''
    }`;
  }
} catch {
  // cookies off: the sign-up is recorded without its source
}

// Requests to our own API carry the CSRF header: the session cookie alone never changes data.
// They also say whether the person used the app in the last 5 minutes: only that keeps the
// session alive, so a tab left open (polling notifications) still logs out after 2 idle hours.
let lastInput = Date.now();
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
  window.addEventListener(ev, () => (lastInput = Date.now()), { passive: true, capture: true });
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('/') || url.startsWith(window.location.origin)) {
    const headers = new Headers(
      init.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set('x-erp4-csrf', '1');
    if (Date.now() - lastInput < 5 * 60_000) headers.set('x-erp4-active', '1');
    const r = await nativeFetch(input, { ...init, headers });
    // The session ended (idle, logged out elsewhere): back to the login page.
    if (r.status === 401 && !/\/v1\/auth\/(me|login)/.test(url))
      window.dispatchEvent(new Event('erp4:logged-out'));
    return r;
  }
  return nativeFetch(input, init);
};
const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000, retry: 1 } },
});

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <AuthGate>
          <DrillHost>
            <App />
          </DrillHost>
        </AuthGate>
      </QueryClientProvider>
    </StrictMode>,
  );
}
