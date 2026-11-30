/* global document, window, setTimeout, IntersectionObserver */
/* ERP4 site: the live product screen in the hero. It plays a loop: the install boots, an agent gets
   one sentence, builds a vendors screen, waits for approval, and the new screen opens. The markup
   holds the finished home scene, so without this script (or with reduced motion) it still reads. */
(() => {
  const live = document.getElementById('live');
  if (!live) return;

  const tick = document.querySelector('.ticker');

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const $ = (s) => live.querySelector(s);
  const $$ = (s) => [...live.querySelectorAll(s)];
  const typed = $('.typed');
  const sentence = typed.textContent;
  const steps = $$('.runs > div');
  const bootLines = $$('.term > div');
  const kpis = $$('.kpis b');
  const pointer = $('.pointer');
  const approve = $('.approve');
  const stage = $('.stage');

  // Wait while the screen is off view or the tab is hidden, so the loop costs nothing there.
  let seen = false;
  let wake = null;
  new IntersectionObserver(([e]) => {
    seen = e.isIntersecting;
    // The border, orb and ticker animations pause too.
    live.classList.toggle('off', !seen);
    if (tick) tick.classList.toggle('off', !seen);
    if (seen && wake) {
      wake();
      wake = null;
    }
  }).observe(live);
  const sleep = async (ms) => {
    await new Promise((r) => setTimeout(r, ms));
    while (!seen || document.hidden) {
      await new Promise((r) => {
        wake = r;
        setTimeout(r, 1000);
      });
    }
  };

  const fmt = (n) => Math.round(n).toLocaleString('en-US');
  const countUp = (el, to, ms) => {
    const t0 = window.performance.now();
    const step = (t) => {
      const p = Math.min(1, (t - t0) / ms);
      el.textContent = fmt(to * (1 - Math.pow(1 - p, 3)));
      if (p < 1) window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  };

  const pointAt = (el, dx = 0, dy = 0) => {
    const s = stage.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    pointer.style.transform = `translate(${b.left - s.left + b.width / 2 + dx}px, ${b.top - s.top + b.height / 2 + dy}px)`;
  };

  const reset = () => {
    live.classList.remove('sent', 'press', 'click', 'thinking');
    typed.textContent = '';
    steps.forEach((s) => s.classList.remove('run', 'ok'));
    bootLines.forEach((l) => l.classList.remove('in'));
    kpis.forEach((k) => (k.textContent = '0'));
    pointer.style.opacity = '0';
  };

  const loop = async () => {
    live.classList.add('play');
    for (;;) {
      reset();
      // 1. The install boots.
      live.dataset.s = 'boot';
      await sleep(400);
      for (const l of bootLines) {
        l.classList.add('in');
        await sleep(l === bootLines[0] ? 600 : 260);
      }
      await sleep(900);

      // 2. The home screen, then one sentence.
      live.dataset.s = 'home';
      kpis.forEach((k) => countUp(k, Number(k.dataset.n), 1400));
      await sleep(900);
      for (let i = 1; i <= sentence.length; i++) {
        typed.textContent = sentence.slice(0, i);
        await sleep(sentence[i - 1] === ' ' ? 70 : 34);
      }
      await sleep(350);
      live.classList.add('sent', 'press');
      await sleep(160);
      live.classList.remove('press');
      live.classList.add('thinking');

      // 3. The agent works, step by step, and stops for approval.
      for (const s of steps) {
        s.classList.add('run');
        if (s.classList.contains('wait')) break;
        await sleep(850);
        s.classList.replace('run', 'ok');
      }
      live.classList.remove('thinking');
      await sleep(500);

      // 4. A person approves.
      pointer.style.transition = 'none';
      pointAt(approve, 60, 70);
      void pointer.offsetWidth; // apply the start position before the move is animated
      await sleep(30);
      pointer.style.transition = '';
      pointer.style.opacity = '1';
      pointAt(approve, 4, 4);
      await sleep(1000);
      live.classList.add('click');
      await sleep(180);
      live.classList.remove('click');
      steps[steps.length - 1].classList.replace('run', 'ok');
      await sleep(500);
      pointer.style.opacity = '0';
      await sleep(500);

      // 5. The new screen opens, with drill-down to the lines.
      live.dataset.s = 'built';
      await sleep(4200);
    }
  };
  loop();
})();
