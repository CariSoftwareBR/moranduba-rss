(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  document.documentElement.classList.add("js");

  /* ---------- Idioma ---------- */
  const en = { title: document.title, copied: "Copied" };
  $$("[data-i18n]").forEach((el) => (en[el.dataset.i18n] = el.textContent));
  const store = {
    get: () => { try { return localStorage.getItem("lang"); } catch { return null; } },
    set: (v) => { try { localStorage.setItem("lang", v); } catch {} },
  };
  const known = (l) => (["en", "pt", "es"].includes(l) ? l : null);
  let lang =
    known(new URLSearchParams(location.search).get("lang")) ||
    known(store.get()) ||
    known((navigator.language || "en").slice(0, 2).toLowerCase()) ||
    "en";
  const t = (k) => (I18N[lang] && I18N[lang][k]) || en[k];

  function applyLang() {
    document.documentElement.lang = lang === "pt" ? "pt-BR" : lang;
    document.title = t("title");
    $$("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
    $$("[data-lang]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.lang === lang));
    buildSift();
    buildKeys();
    showShot(shot, false);
    hero.build();
  }
  $$("[data-lang]").forEach((b) =>
    b.addEventListener("click", () => {
      lang = b.dataset.lang;
      store.set(lang);
      applyLang();
    }),
  );

  /* ---------- Abertura: manchetes soltas que se juntam na palavra "moranduba" ---------- */
  const hero = (() => {
    const section = $(".hero"), canvas = $(".hero-canvas"), slot = $(".word-slot"), ctx = canvas.getContext("2d");
    const COLORS = ["#ffffff", "#9dbbd9", "#ff7a17"];
    const mask = document.createElement("canvas"), mctx = mask.getContext("2d", { willReadFrequently: true });
    let W = 0, H = 0, dpr = 1, parts = [], sprites = [], glyph = {}, ch = 0, wordBox = null, wordFont = "", lines = [];
    let started = 0, visible = true, raf = 0, ripple = null, nextRipple = 0, last = 0;
    const mouse = { x: -9999, y: -9999 };

    // Uma tira de letras prontas por cor: copiar imagem é bem mais rápido que fillText por letra.
    function makeSprites(chars, size) {
      const font = `600 ${size}px Geist, system-ui, sans-serif`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.font = font;
      ch = Math.ceil(size * 1.35);
      glyph = {};
      let x = 0;
      for (const c of chars) {
        const w = ctx.measureText(c).width;
        glyph[c] = { x, w, sw: Math.ceil(w) + 2 };
        x += glyph[c].sw + 1;
      }
      sprites = COLORS.map((color) => {
        const s = document.createElement("canvas");
        s.width = Math.ceil(x * dpr);
        s.height = Math.ceil(ch * dpr);
        const c2 = s.getContext("2d");
        c2.scale(dpr, dpr);
        c2.font = font;
        c2.fillStyle = color;
        c2.textBaseline = "middle";
        for (const c of chars) c2.fillText(c, glyph[c].x + 1, ch / 2);
        return s;
      });
    }

    function build() {
      const r = section.getBoundingClientRect(), s = slot.getBoundingClientRect();
      W = Math.round(r.width);
      H = Math.round(r.height);
      if (!W || !H) return;
      dpr = Math.min(devicePixelRatio || 1, 2);
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      const pad = Math.max(16, W * 0.035), top = s.top - r.top, availH = s.height, availW = W - pad * 2;
      const words = W < 720 ? ["moran", "duba"] : ["moranduba"];
      mctx.font = "800 100px Gabarito, system-ui, sans-serif";
      const widest = Math.max(...words.map((w) => mctx.measureText(w).width));
      const lh = 0.86;
      const size = Math.min((availW / widest) * 100, availH / (words.length * lh + 0.05));
      wordFont = `800 ${size}px Gabarito, system-ui, sans-serif`;
      mask.width = W;
      mask.height = H;
      mctx.font = wordFont;
      mctx.fillStyle = "#fff";
      const blockH = size * lh * words.length, y0 = top + (availH - blockH) / 2 + size * 0.76;
      lines = words.map((w, i) => ({ w, x: words.length > 1 ? pad : (W - mctx.measureText(w).width) / 2, y: y0 + i * size * lh }));
      lines.forEach((l) => mctx.fillText(l.w, l.x, l.y));
      wordBox = { x: lines[0].x, y: lines[lines.length - 1].y };

      const small = Math.max(5.6, Math.min(10, size / 30)), rowH = small * 0.98;
      const titles = NEWS[lang].map((n) => n[0] + "  ");
      makeSprites(new Set(titles.join("") + " "), small);
      const data = mctx.getImageData(0, 0, W, H).data;
      const ink = (x, y) => data[((y | 0) * W + (x | 0)) * 4 + 3] > 110;

      parts = [];
      let ti = 0, ci = 0, line = null;
      const newLine = () => {
        const pick = Math.random();
        line = {
          x: Math.random() * (W + 500),
          y: Math.random() * (top + availH),
          v: (12 + Math.random() * 34) * (Math.random() < 0.5 ? -1 : 1),
          adv: 0,
          c: pick < 0.12 ? 2 : pick < 0.55 ? 0 : 1,
        };
      };
      newLine();
      const yTop = Math.max(0, lines[0].y - size), yBot = Math.min(H - 1, lines[lines.length - 1].y + size * 0.1);
      for (let y = yTop; y < yBot; y += rowH) {
        for (let x = 0; x < W - 12; ) {
          const c = titles[ti][ci], g = glyph[c];
          if (!ink(x + g.w * 0.3, y) && !ink(x + g.w * 0.7, y)) { x += 1.5; continue; }
          if (c !== " ") parts.push({ g, line, a: line.adv, hx: x - 1, hy: y - ch / 2, d: (x / W) * 0.75 + Math.random() * 0.45, ox: 0, oy: 0, vx: 0, vy: 0, rx: 0, ry: 0 });
          x += g.w;
          line.adv += g.w;
          if (++ci >= titles[ti].length) { ci = 0; ti = (ti + 1) % titles.length; newLine(); }
        }
      }
      if (calm.matches) draw(performance.now());
      else kick();
    }

    const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
    const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

    function draw(now) {
      if (!started) started = now;
      const still = calm.matches;
      const time = (now - started) / 1000, dt = Math.min(0.033, (now - last) / 1000 || 0.016);
      last = now;
      const sc = still ? 0 : clamp((scrollY / H - 0.12) / 0.6);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // Fundo tênue da palavra, para a forma ficar legível atrás das letrinhas.
      const body = still ? 1 : clamp((time - 1.9) / 1.2) * (1 - sc);
      if (body > 0) {
        ctx.globalAlpha = 0.34 * body;
        ctx.fillStyle = "#6fa3d8";
        ctx.font = wordFont;
        lines.forEach((l) => ctx.fillText(l.w, l.x, l.y));
      }

      // De tempos em tempos uma onda sai do pé da palavra, como o sinal do ícone do RSS.
      if (!still && time > 3.4 && now > nextRipple) {
        ripple = { x: wordBox.x, y: wordBox.y, t: now };
        nextRipple = now + 6500;
      }
      const R = ripple ? ((now - ripple.t) / 1000) * Math.max(520, W * 0.55) : -1;
      if (ripple && R > W * 1.3) ripple = null;

      const damp = Math.pow(0.0025, dt), span = W + 500;
      for (const p of parts) {
        const l = p.line;
        const k = still ? 1 : ease(clamp((time - 0.5 - p.d) / 1.5)) * (1 - ease(clamp(sc * 1.5 - p.d * 0.4)));
        let nx = 0, ny = 0;
        if (k < 1) {
          nx = ((((l.x + l.v * time) % span) + span) % span) - 300 + p.a;
          ny = l.y;
        }
        const x = nx + (p.hx - nx) * k, y = ny + (p.hy - ny) * k;
        let c = l.c, lift = 0;
        if (k > 0.98 && !still) {
          const dx = x - mouse.x, dy = y - mouse.y, d2 = dx * dx + dy * dy;
          if (d2 < 12100) {
            const d = Math.sqrt(d2) || 1, f = (1 - d / 110) * 5200;
            p.vx += (dx / d) * f * dt;
            p.vy += (dy / d) * f * dt;
          }
          if (ripple) {
            const rx = x - ripple.x, ry = y - ripple.y, rd = Math.sqrt(rx * rx + ry * ry) || 1, b = 1 - Math.abs(rd - R) / 70;
            if (b > 0) {
              lift = b * 9;
              if (b > 0.35) c = 2;
              p.rx = rx / rd;
              p.ry = ry / rd;
            }
          }
        }
        p.vx = (p.vx - p.ox * 60 * dt) * damp;
        p.vy = (p.vy - p.oy * 60 * dt) * damp;
        p.ox += p.vx * dt;
        p.oy += p.vy * dt;
        ctx.globalAlpha = 0.5 + 0.5 * k * k;
        const g = p.g;
        ctx.drawImage(sprites[c], g.x * dpr, 0, g.sw * dpr, ch * dpr, x + p.ox + p.rx * lift, y + p.oy + p.ry * lift, g.sw, ch);
      }
      ctx.globalAlpha = 1;
    }

    function loop(now) {
      raf = 0;
      draw(now);
      kick();
    }
    function kick() {
      if (!raf && visible && !document.hidden && !calm.matches) raf = requestAnimationFrame(loop);
    }

    new IntersectionObserver(([e]) => { visible = e.isIntersecting; kick(); }).observe(section);
    document.addEventListener("visibilitychange", kick);
    calm.addEventListener("change", build);
    const at = (e) => { const r = section.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    section.addEventListener("pointermove", (e) => { if (e.pointerType !== "touch") Object.assign(mouse, at(e)); });
    section.addEventListener("pointerleave", () => { mouse.x = mouse.y = -9999; });
    section.addEventListener("pointerdown", (e) => { const t0 = performance.now(); ripple = { ...at(e), t: t0 }; nextRipple = t0 + 6500; });
    let rt;
    // No celular a barra do navegador muda a altura ao rolar; só refaz quando a mudança é de verdade.
    addEventListener("resize", () => {
      clearTimeout(rt);
      rt = setTimeout(() => { if (section.offsetWidth !== W || Math.abs(section.offsetHeight - H) > 90) build(); }, 180);
    });
    return { build };
  })();

  /* ---------- Do barulho à notícia: a rolagem escolhe a etapa ---------- */
  const sift = $(".sift"), list = $(".sift-list"), steps = $$(".sift-step"), dots = $$(".sift-dots i");
  const JX = [0, 26, -14, 34, 8, -20, 18, -6, 30, -16, 12, -4], JR = [0.6, -0.9, 1.1, -0.5, 0.8, -1.2, 0.4, 1, -0.7, 0.9, -1, 0.5];
  let rows = [], step = -1;

  function add(parent, tag, text, cls) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    parent.append(el);
    return el;
  }

  function buildSift() {
    list.textContent = "";
    rows = NEWS[lang].map(([title, score, group, sum], i) => {
      const li = add(list, "li", null, "row");
      add(li, "b", title);
      if (group === "A") add(li, "em", NEWS.sources[lang]);
      if (score) add(li, "span", score, "score");
      if (sum) { add(li, "small", sum); li.dataset.top = ""; }
      return { li, score, group, i, top: !!sum };
    });
    layout();
  }

  function layout() {
    const h = list.clientHeight, gap = 5, base = h / rows.length, s = Math.max(step, 0);
    const wide = list.clientWidth > 460 ? 1 : 0.35;
    const dups = rows.filter((r) => r.group === "a"), live = rows.filter((r) => r.group !== "a");
    const place = (r, y, height, x = 0, rot = 0, o = 1) => {
      r.li.style.height = height + "px";
      r.li.style.transform = `translate(${x}px, ${y}px) rotate(${rot}deg)`;
      r.li.style.opacity = o;
    };
    if (s === 0) {
      rows.forEach((r) => place(r, r.i * base, base - gap, JX[r.i] * wide, JR[r.i]));
      return;
    }
    const order = s >= 2 ? [...live].sort((a, b) => b.score - a.score) : live;
    if (s < 3) {
      const rh = Math.min(58, h / live.length), off = (h - rh * live.length) / 2;
      order.forEach((r, i) => place(r, off + i * rh, rh - gap));
      const lead = order.findIndex((r) => r.group === "A");
      dups.forEach((r) => place(r, off + lead * rh, rh - gap, 0, 0, 0));
    } else {
      const rh = Math.min(128, h / 4), off = (h - rh * 4) / 2;
      order.forEach((r, i) => (r.top ? place(r, off + i * rh, rh - 10) : place(r, h + 60 + i * 12, base - gap, (i % 2 ? 40 : -40) * wide, i % 2 ? 5 : -5, 0)));
      dups.forEach((r) => place(r, off, base - gap, 0, 0, 0));
    }
  }

  function onScroll() {
    const r = sift.getBoundingClientRect(), p = -r.top / (r.height - innerHeight);
    const s = Math.max(0, Math.min(3, Math.floor(p * 4)));
    if (s === step) return;
    step = s;
    sift.dataset.step = s;
    steps.forEach((el, i) => { el.classList.toggle("on", i === s); el.classList.toggle("past", i < s); });
    dots.forEach((el, i) => el.classList.toggle("on", i === s));
    layout();
  }
  addEventListener("scroll", onScroll, { passive: true });
  new ResizeObserver(layout).observe(list);

  /* ---------- Telas do app ---------- */
  let shot = "reader";
  const panel = $("#shot"), tabs = $$("[role=tab]");
  async function showShot(name, animate = true) {
    shot = name;
    tabs.forEach((b) => {
      const on = b.dataset.shot === name;
      b.setAttribute("aria-selected", on);
      b.tabIndex = on ? 0 : -1;
    });
    panel.setAttribute("aria-labelledby", "tab-" + name);
    const src = `img/${name}-${lang}.webp`;
    const img = new Image(780, 486);
    img.src = src;
    img.alt = `Moranduba RSS: ${t(`app.${name}.t`)}`;
    try { await img.decode(); } catch {}
    if (src !== `img/${shot}-${lang}.webp`) return;
    if (animate && !calm.matches) img.className = "in";
    panel.append(img);
    const clean = () => { while (img.previousElementSibling) img.previousElementSibling.remove(); };
    if (img.className) img.addEventListener("animationend", clean);
    else clean();
  }
  tabs.forEach((b, i) => {
    b.addEventListener("click", () => { if (shot !== b.dataset.shot) showShot(b.dataset.shot); });
    b.addEventListener("keydown", (e) => {
      const d = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      const n = tabs[(i + d + tabs.length) % tabs.length];
      n.focus();
      showShot(n.dataset.shot);
    });
  });

  /* ---------- Atalhos ---------- */
  const klist = $(".keys-list"), live = $("#keys-live");
  let items = [], cur = 0, keysOn = false;
  function buildKeys() {
    klist.textContent = "";
    cur = 0;
    items = NEWS[lang].filter((n) => n[3]).sort((a, b) => b[1] - a[1]).map(([title, , , sum], i) => {
      const li = add(klist, "li", null, "item");
      li.innerHTML = '<b></b><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v18l-6-5-6 5z"/></svg><div><p></p></div>';
      $("b", li).textContent = title;
      $("p", li).textContent = sum;
      li.addEventListener("click", () => { cur = i; press("o"); });
      return li;
    });
    items[0].classList.add("cur");
  }
  function press(k) {
    const btn = $(`[data-key=${k}]`);
    btn.classList.add("down");
    setTimeout(() => btn.classList.remove("down"), 160);
    if (k === "j") cur = Math.min(items.length - 1, cur + 1);
    if (k === "k") cur = Math.max(0, cur - 1);
    const it = items[cur];
    if (k === "o") {
      items.forEach((x) => x !== it && x.classList.remove("open"));
      if (it.classList.toggle("open")) it.classList.add("read");
    }
    if (k === "m") it.classList.toggle("read");
    if (k === "s") it.classList.toggle("saved");
    items.forEach((x) => x.classList.toggle("cur", x === it));
    live.textContent = `${$("b", it).textContent}: ${t("keys." + k)}`;
  }
  $$("[data-key]").forEach((b) => b.addEventListener("click", () => press(b.dataset.key)));
  new IntersectionObserver(([e]) => { keysOn = e.isIntersecting; }, { threshold: 0.35 }).observe($(".keys"));
  addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (keysOn && !e.ctrlKey && !e.metaKey && !e.altKey && k.length === 1 && "jkoms".includes(k)) press(k);
  });

  /* ---------- Nuvem ou máquina ---------- */
  const where = $$(".switch button");
  where.forEach((b) =>
    b.addEventListener("click", () => {
      const w = b.dataset.where;
      where.forEach((x) => x.setAttribute("aria-pressed", x === b));
      $(".providers").dataset.where = w;
      $$(".ai-note").forEach((n) => { n.hidden = n.dataset.note !== w; });
    }),
  );

  /* ---------- Arcos do nome ---------- */
  const arcs = $(".arcs");
  new IntersectionObserver(([e], o) => {
    if (e.isIntersecting) { arcs.classList.add("on"); o.disconnect(); }
  }, { threshold: 0.35 }).observe(arcs);

  /* ---------- Copiar ---------- */
  $$("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const src = $("#" + b.dataset.copy);
      try { await navigator.clipboard.writeText(src.textContent.trim()); }
      catch { getSelection().selectAllChildren(src); return; }
      b.textContent = t("copied");
      setTimeout(() => { b.textContent = t("copy"); }, 1800);
    }),
  );

  applyLang();
  onScroll();
  // A palavra é desenhada com a fonte da página: refaz quando ela chega.
  Promise.all([document.fonts.load("800 100px Gabarito", "moranduba"), document.fonts.load("600 12px Geist", "moranduba")]).then(() => hero.build(), () => {});
})();
