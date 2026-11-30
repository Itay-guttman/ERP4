/* global document, window, location, URL, URLSearchParams, sessionStorage, localStorage, fetch, IntersectionObserver */
// Sign-in and GitHub star calls to action across the site: the hero, the end of key sections,
// the closing section and a bar that follows the reader. Links into the app carry where the
// visitor came from (UTM tags of the link that brought them here), or else which button they used,
// so the admin's sign-up list shows the source.
(() => {
  const APP = 'https://app.erp-4.com/';
  const REPO = 'https://github.com/Itay-guttman/ERP4';
  const lang = (document.documentElement.lang || 'en').slice(0, 2);
  const T = {
    en: {
      try: 'Try it free',
      signin: 'Sign in',
      google: 'Sign in with Google',
      note: 'Free. No card, no install: you get your own demo company.',
      star: 'Star on GitHub',
      bar: 'ERP4 is free and open. Try it in your browser.',
      close: 'Close',
      strips: {
        product: [
          'Click through it yourself',
          'Sign in with Google and get your own demo company. No card, no install.',
        ],
        spend: [
          'Try invoices, expenses and purchasing',
          'Your own demo company opens right away. Nothing to install.',
        ],
        selfhost: [
          'Not ready to install?',
          'Try the hosted version first. Install it on your own server when you are ready.',
        ],
        faq: [
          'Still have questions?',
          'The fastest answer is to try it. Free, with your Google account.',
        ],
      },
    },
    es: {
      try: 'Pruébalo gratis',
      signin: 'Entrar',
      google: 'Entrar con Google',
      note: 'Gratis. Sin tarjeta ni instalación: recibes tu propia empresa demo.',
      star: 'Star en GitHub',
      bar: 'ERP4 es gratis y abierto. Pruébalo en el navegador.',
      close: 'Cerrar',
      strips: {
        product: [
          'Recórrelo tú mismo',
          'Entra con Google y obtén tu propia empresa demo. Sin tarjeta ni instalación.',
        ],
        spend: [
          'Prueba facturas, gastos y compras',
          'Tu empresa demo se abre al instante. Nada que instalar.',
        ],
        selfhost: [
          '¿Todavía no quieres instalar?',
          'Prueba primero la versión alojada. Instálalo en tu servidor cuando quieras.',
        ],
        faq: [
          '¿Más preguntas?',
          'La respuesta más rápida es probarlo. Gratis, con tu cuenta de Google.',
        ],
      },
    },
    de: {
      try: 'Kostenlos testen',
      signin: 'Anmelden',
      google: 'Mit Google anmelden',
      note: 'Kostenlos. Ohne Karte, ohne Installation: du bekommst deine eigene Demo-Firma.',
      star: 'Star auf GitHub',
      bar: 'ERP4 ist kostenlos und offen. Teste es im Browser.',
      close: 'Schließen',
      strips: {
        product: [
          'Klick dich selbst durch',
          'Mit Google anmelden und eine eigene Demo-Firma bekommen. Ohne Karte, ohne Installation.',
        ],
        spend: [
          'Rechnungen, Ausgaben und Einkauf testen',
          'Deine Demo-Firma ist sofort bereit. Nichts zu installieren.',
        ],
        selfhost: [
          'Noch nicht installieren?',
          'Teste zuerst die gehostete Version. Installiere es auf deinem Server, wenn du so weit bist.',
        ],
        faq: [
          'Noch Fragen?',
          'Am schnellsten beantwortet sie ein Test. Kostenlos, mit deinem Google-Konto.',
        ],
      },
    },
    he: {
      try: 'לנסות בחינם',
      signin: 'כניסה',
      google: 'כניסה עם Google',
      note: 'בחינם. בלי כרטיס אשראי ובלי התקנה: מקבלים חברת הדגמה משלכם.',
      star: 'כוכב ב-GitHub',
      bar: 'ERP4 חינמי ופתוח. נסו אותו בדפדפן.',
      close: 'סגירה',
      strips: {
        what: [
          'רוצים לראות בעצמכם?',
          'נכנסים עם Google ומקבלים חברת הדגמה משלכם. בלי כרטיס ובלי התקנה.',
        ],
        checks: ['עוד שאלות?', 'הדרך הכי מהירה לענות עליהן היא לנסות. בחינם, עם חשבון Google.'],
      },
    },
  }[lang];
  if (!T) return;
  const t = T;

  // Where the visitor came from: UTM tags on this visit, kept while they move between pages.
  const KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'ref'];
  let incoming = {};
  try {
    const q = new URLSearchParams(location.search);
    for (const k of KEYS) if (q.get(k)) incoming[k] = q.get(k).slice(0, 200);
    // Only the referring site's name, never its path or query.
    const host = document.referrer ? new URL(document.referrer).hostname : '';
    if (!incoming.ref && host && !/(^|\.)erp-4\.com$/.test(host) && host !== location.hostname)
      incoming.ref = host.slice(0, 200);
    if (Object.keys(incoming).length) sessionStorage.setItem('erp4_src', JSON.stringify(incoming));
    else incoming = JSON.parse(sessionStorage.getItem('erp4_src') || '{}');
  } catch {
    incoming = {};
  }
  const appUrl = (placement) => {
    const u = new URL(APP);
    const src = Object.keys(incoming).length
      ? incoming
      : { utm_source: 'erp-4.com', utm_medium: 'site' };
    for (const [k, v] of Object.entries(src)) u.searchParams.set(k, v);
    if (!u.searchParams.has('utm_content')) u.searchParams.set('utm_content', placement);
    return u.href;
  };

  const GH =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.53-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z"/></svg>';
  const G =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.1 3.5-8.7Z"/><path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.1 0-5.8-2.1-6.7-5H1.3v3.1A12 12 0 0 0 12 24Z"/><path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1Z"/><path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1c.9-2.8 3.6-4.9 6.7-4.9Z"/></svg>';
  const el = (html) => {
    const d = document.createElement('div');
    d.innerHTML = html.trim();
    return d.firstElementChild;
  };
  const signIn = (placement, cls = 'btn btn-white') =>
    `<a class="${cls}" data-cta="${placement}" href="${appUrl(placement)}">${G}${t.google}</a>`;
  const star = (cls = 'btn') =>
    `<a class="${cls}" href="${REPO}" data-star>${GH}${t.star}<span class="stars" hidden></span></a>`;

  // Header: a Sign in button on every page, on phones too.
  const headerEnd = document.querySelector('header .end');
  if (headerEnd && !headerEnd.querySelector('a[href^="' + APP + '"]')) {
    const gh = headerEnd.querySelector('a.btn[href^="https://github.com/"]');
    const a = el(`<a class="btn btn-sm" href="${APP}">${t.signin}</a>`);
    if (gh) gh.before(a);
    else headerEnd.append(a);
  }
  document.querySelectorAll('header a[href^="' + APP + '"]').forEach((a) => {
    a.href = appUrl('header');
    a.classList.remove('hide-xs');
  });

  // Hero: signing in comes first, deploying second.
  const hero = document.querySelector('.hero .actions');
  if (hero) {
    hero.querySelectorAll('.btn-white').forEach((b) => b.classList.remove('btn-white'));
    hero.prepend(el(signIn('hero')));
    hero.after(el(`<p class="cta-note">${t.note}</p>`));
  }

  // The end of key sections.
  for (const [id, [title, body]] of Object.entries(t.strips)) {
    const section = document.querySelector(`section#${id}`);
    if (!section) continue;
    // In its own .wrap: some section .wraps are grids, where the strip would land in one column.
    const wrap = el('<div class="wrap"></div>');
    section.append(wrap);
    wrap.append(
      el(`<div class="cta-strip">
        <div><b>${title}</b><span>${body}</span></div>
        <div class="actions">${signIn(id)}${star()}</div>
      </div>`),
    );
  }

  // Closing: sign in next to the star.
  const closing = document.querySelector('.closing .actions');
  if (closing) {
    closing.querySelectorAll('.btn-white').forEach((b) => b.classList.remove('btn-white'));
    closing.prepend(el(signIn('closing')));
  }

  // A bar that follows the reader once the hero is out of view, until they close it.
  let closed = false;
  try {
    closed = sessionStorage.getItem('erp4_bar') === 'closed';
  } catch {
    // storage off: the bar shows
  }
  const heroBox = document.querySelector('.hero');
  if (!closed && heroBox && 'IntersectionObserver' in window) {
    const bar = el(`<div class="cta-bar" role="region" aria-label="${t.try}">
      <span>${t.bar}</span>
      ${signIn('bar', 'btn btn-sm btn-white')}
      ${star('btn btn-sm')}
      <button type="button" class="cta-x" aria-label="${t.close}">×</button>
    </div>`);
    document.body.append(bar);
    let pastHero = false;
    let atEnd = false;
    const show = () => {
      const on = pastHero && !atEnd;
      bar.classList.toggle('on', on);
      // Out of sight is out of reach: no tabbing into a hidden bar.
      bar.inert = !on;
      bar.setAttribute('aria-hidden', String(!on));
    };
    show();
    new IntersectionObserver(([e]) => {
      pastHero = !e.isIntersecting;
      show();
    }).observe(heroBox);
    const end = document.querySelector('.closing') || document.querySelector('footer');
    if (end)
      new IntersectionObserver(([e]) => {
        atEnd = e.isIntersecting;
        show();
      }).observe(end);
    bar.querySelector('.cta-x').addEventListener('click', () => {
      bar.remove();
      try {
        sessionStorage.setItem('erp4_bar', 'closed');
      } catch {
        // nothing to keep
      }
    });
  }

  // The star count on every GitHub star button, from GitHub (kept for an hour).
  const showStars = (n) => {
    if (!(n > 0)) return;
    const text = n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
    document.querySelectorAll('[data-star] .stars, header .stars').forEach((s) => {
      s.textContent = text;
      s.hidden = false;
    });
  };
  document.querySelectorAll('header a.btn[href="' + REPO + '"]').forEach((a) => {
    if (!a.querySelector('.stars')) a.append(el('<span class="stars" hidden></span>'));
  });
  try {
    const c = JSON.parse(localStorage.getItem('erp4_stars') || 'null');
    if (c && Date.now() - c.at < 3600e3) return showStars(c.n);
  } catch {
    // no cache
  }
  fetch('https://api.github.com/repos/Itay-guttman/ERP4')
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!j || typeof j.stargazers_count !== 'number') return;
      showStars(j.stargazers_count);
      try {
        localStorage.setItem(
          'erp4_stars',
          JSON.stringify({ n: j.stargazers_count, at: Date.now() }),
        );
      } catch {
        // no cache
      }
    })
    .catch(() => undefined);
})();
