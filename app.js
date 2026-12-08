(async () => {
  "use strict";

  const { CONSOLES } = window;
  // Prefer the generated database (scripts/build-db.mjs); fall back to the curated list in games.js.
  let GAMES = window.GAMES;
  let dataSource = "curated";
  try {
    const res = await fetch("data/games.json", { cache: "no-cache" });
    if (res.ok) {
      const db = await res.json();
      if (db.games?.length) { GAMES = db.games.filter((g) => CONSOLES[g.console]); dataSource = "launchbox"; }
    }
  } catch (_) { /* no generated data (or opened from file://) */ }
  const THUMBS = "https://raw.githubusercontent.com/libretro-thumbnails";
  const STORE_KEY = "retroswipe.filters.v1";

  // Give every game a stable id for history / sharing.
  GAMES.forEach((g) => {
    g.id = `${g.console}-${g.title}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  });

  const $ = (id) => document.getElementById(id);
  const els = {
    card: $("card"), empty: $("empty"), poolCount: $("poolCount"),
    prev: $("prevBtn"), next: $("nextBtn"), share: $("shareBtn"),
    drawer: $("filters"), scrim: $("scrim"), badge: $("filterBadge"),
    consoleChips: $("consoleChips"), genreChips: $("genreChips"),
    yearMin: $("yearMin"), yearMax: $("yearMax"), yearOut: $("yearOut"), yearFill: $("yearFill"),
    minRating: $("minRating"), ratingOut: $("ratingOut"),
    apply: $("applyFilters"), toast: $("toast"),
  };

  // ---------- filter state ----------
  const ALL_CONSOLES = Object.keys(CONSOLES).filter((k) => GAMES.some((g) => g.console === k));
  const ALL_GENRES = [...new Set(GAMES.map((g) => g.genre))].sort();
  const YEAR_MIN = Math.min(...GAMES.map((g) => g.year));
  const YEAR_MAX = Math.max(...GAMES.map((g) => g.year));

  const defaults = () => ({
    consoles: [...ALL_CONSOLES], genres: [...ALL_GENRES],
    yearFrom: YEAR_MIN, yearTo: YEAR_MAX, minRating: 0,
  });

  let filters = loadFilters();   // applied filters
  let draft = clone(filters);    // filters being edited in the drawer

  function clone(f) { return { ...f, consoles: [...f.consoles], genres: [...f.genres] }; }

  function loadFilters() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY));
      if (saved) {
        const f = { ...defaults(), ...saved };
        f.consoles = f.consoles.filter((c) => ALL_CONSOLES.includes(c));
        f.genres = f.genres.filter((g) => ALL_GENRES.includes(g));
        return f;
      }
    } catch (_) { /* storage unavailable */ }
    return defaults();
  }
  function saveFilters() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(filters)); } catch (_) {}
  }

  const matches = (g, f) =>
    f.consoles.includes(g.console) &&
    f.genres.includes(g.genre) &&
    g.year >= f.yearFrom && g.year <= f.yearTo &&
    g.rating >= f.minRating;

  const poolFor = (f) => GAMES.filter((g) => matches(g, f));

  function activeFilterCount(f) {
    let n = 0;
    if (f.consoles.length !== ALL_CONSOLES.length) n++;
    if (f.genres.length !== ALL_GENRES.length) n++;
    if (f.yearFrom !== YEAR_MIN || f.yearTo !== YEAR_MAX) n++;
    if (f.minRating > 0) n++;
    return n;
  }

  // ---------- random picking ----------
  // A shuffled "bag" so you see every matching game before any repeats.
  let pool = [];
  let bag = [];
  const trail = [];
  let histIndex = -1;

  function refillBag(excludeId) {
    bag = pool.map((g) => g.id);
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    // avoid showing the same game twice in a row across refills
    if (bag.length > 1 && bag[bag.length - 1] === excludeId) {
      [bag[0], bag[bag.length - 1]] = [bag[bag.length - 1], bag[0]];
    }
  }

  function drawRandom() {
    if (!pool.length) return null;
    if (!bag.length) refillBag(current()?.id);
    const id = bag.pop();
    return GAMES.find((g) => g.id === id);
  }

  const current = () => (histIndex >= 0 ? trail[histIndex] : null);

  // Swipe right / next button: a new game (or forward again after going back).
  function showNext(direction = "right") {
    // Moving forward through history if the user went back earlier.
    if (histIndex < trail.length - 1) {
      histIndex++;
    } else {
      const g = drawRandom();
      if (!g) return;
      trail.push(g);
      if (trail.length > 100) trail.shift();
      histIndex = trail.length - 1;
    }
    transition(direction);
  }

  // Swipe left / back button: the previous game in this session.
  function showPrev(direction = "left") {
    if (histIndex <= 0) { toast("This is the first game"); return false; }
    histIndex--;
    transition(direction);
    return true;
  }

  // ---------- rendering ----------
  const thumbUrl = (g, type) => {
    // libretro-thumbnails replaces these characters with "_"
    const file = g.snap.replace(/[&*/:`<>?\\|"]/g, "_");
    return `${THUMBS}/${CONSOLES[g.console].repo}/master/${type}/${encodeURIComponent(file)}.png`;
  };

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const ICONS = {
    wiki: '<svg viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5v14zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/></svg>',
    play: '<svg viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="14" rx="4"/><path d="M10 9l5 3-5 3z" fill="currentColor"/></svg>',
    db:   '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>',
    clock:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  };

  // Links from the data file are community-sourced: only plain https:// links are used.
  const safeUrl = (u) => (typeof u === "string" && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);

  // The 11-character YouTube id from any watch / youtu.be / embed / shorts link, or null.
  const youtubeId = (u) => {
    const m = safeUrl(u)?.match(/^https:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{11})(?![\w-])/);
    return m ? m[1] : null;
  };

  function links(g) {
    const q = encodeURIComponent(g.title);
    const c = encodeURIComponent(CONSOLES[g.console].name);
    // Direct Wikipedia article when LaunchBox has one, otherwise a search.
    const wiki = safeUrl(g.wiki) || `https://en.wikipedia.org/w/index.php?search=${q}+${encodeURIComponent(g.year + " video game")}`;
    const lb = safeUrl(g.lb);
    return [
      ["Wikipedia", wiki, ICONS.wiki],
      // With a known video, "Gameplay" plays it inside the card (null href = in-page button).
      youtubeId(g.video)
        ? ["Gameplay", null, ICONS.play]
        : ["Gameplay", `https://www.youtube.com/results?search_query=${q}+${c}+gameplay`, ICONS.play],
      ...(lb ? [["LaunchBox", lb, ICONS.db]] : [["MobyGames", `https://www.mobygames.com/search/?q=${q}`, ICONS.db]]),
      ["HowLongToBeat", `https://howlongtobeat.com/?q=${q}`, ICONS.clock],
    ];
  }

  function render(g) {
    hideVideo(); // stop any video from the previous card
    const con = CONSOLES[g.console];
    const vid = youtubeId(g.video);
    const pct = (g.rating / 10) * 100;
    els.card.innerHTML = `
      <span class="stamp stamp-next">NEXT</span>
      <span class="stamp stamp-back">BACK</span>
      <div class="shot">
        <div class="shot-placeholder">LOADING…</div>
        <img alt="Screenshot of ${esc(g.title)}" draggable="false">
        <span class="console-tag">${esc(con.name)}</span>
        <div class="shot-tabs" role="group" aria-label="Screenshot type">
          <button type="button" data-shot="Named_Snaps" aria-pressed="true">Gameplay</button>
          <button type="button" data-shot="Named_Titles" aria-pressed="false">Title</button>
          ${vid ? `<button type="button" data-shot="video" aria-pressed="false">▶ Video</button>` : ""}
        </div>
      </div>
      <div class="card-body">
        <h2 class="title">${esc(g.title)}</h2>
        <div class="meta">
          <span class="pill">${g.year}</span>
          <span class="pill genre">${esc(g.genre)}</span>
          ${g.players ? `<span class="pill">${esc(g.players)} player${g.players === "1" ? "" : "s"}</span>` : ""}
        </div>
        <div class="rating" aria-label="Rating ${g.rating} out of 10">
          <span class="stars" aria-hidden="true"><span class="base">★★★★★</span><span class="fill" style="width:${pct}%">★★★★★</span></span>
          <span class="score">${g.rating.toFixed(1)}<small>/10</small></span>
          ${g.votes ? `<span class="votes">${g.votes.toLocaleString()} rating${g.votes === 1 ? "" : "s"}</span>` : ""}
        </div>
        <p class="desc">${esc(g.desc)}</p>
        <dl class="details">
          ${g.dev ? `<dt>Developer</dt><dd>${esc(g.dev)}</dd>` : ""}
          <dt>Platform</dt><dd>${esc(con.name)} · ${esc(con.maker)}</dd>
        </dl>
        <div class="links">
          ${links(g).map(([label, href, icon]) => href
            ? `<a href="${esc(href)}" target="_blank" rel="noopener">${icon}${label}</a>`
            : `<button type="button" data-play-video>${icon}${label}</button>`).join("")}
        </div>
      </div>`;

    loadShot(g, "Named_Snaps");
    const tabs = [...els.card.querySelectorAll("[data-shot]")];
    const select = (b) => {
      tabs.forEach((x) => x.setAttribute("aria-pressed", x === b));
      if (b.dataset.shot === "video") showVideo(g, vid);
      else { hideVideo(); loadShot(g, b.dataset.shot); }
    };
    tabs.forEach((b) => b.addEventListener("click", () => select(b)));
    els.card.querySelector("[data-play-video]")?.addEventListener("click", () => {
      select(tabs.find((t) => t.dataset.shot === "video"));
      els.card.querySelector(".shot").scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    els.prev.disabled = histIndex <= 0;
    try { window.history.replaceState(null, "", `#${g.id}`); } catch (_) {}
    document.title = `${g.title} · RetroSwipe`;
    preloadNext();
  }

  // ---------- gameplay video ----------
  // Played inside the screenshot area through YouTube's IFrame API with YouTube's own controls
  // turned off. A tap layer on top gives our own minimal controls (tap = pause/play, sound
  // button) and lets swipes work over the video. Nothing loads until Video is tapped, and the
  // player stays hidden behind the screenshot until the video is actually playing.
  let player = null;
  let videoToken = 0;
  let lastSwipeAt = 0; // a swipe ends with a click on the tap layer; ignore that click

  let ytApi = null;
  function loadYouTubeApi() {
    ytApi ??= new Promise((resolve, reject) => {
      if (window.YT?.Player) return resolve(window.YT);
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(window.YT); };
      const s = document.createElement("script");
      s.src = "https://www.youtube.com/iframe_api";
      s.onerror = () => { ytApi = null; reject(new Error("YouTube player failed to load")); };
      document.head.appendChild(s);
    });
    return ytApi;
  }

  const ICON_SOUND_OFF = '<svg viewBox="0 0 24 24"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/></svg>';
  const ICON_SOUND_ON = '<svg viewBox="0 0 24 24"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';

  async function showVideo(g, vid) {
    const shot = els.card.querySelector(".shot");
    hideVideo();
    const token = ++videoToken;
    shot.classList.add("video-on", "video-loading");
    shot.insertAdjacentHTML("beforeend", `
      <div class="yt-host"><div></div></div>
      <div class="video-tap" role="button" aria-label="Pause or play the video">
        <span class="vt-status">LOADING VIDEO…</span>
        <span class="vt-big" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></span>
        <button type="button" class="vt-sound" aria-label="Turn sound on">${ICON_SOUND_OFF}<span>Tap for sound</span></button>
      </div>`);
    const tap = shot.querySelector(".video-tap");
    const sound = tap.querySelector(".vt-sound");
    const status = tap.querySelector(".vt-status");
    let muted = true; // every video starts muted (see onReady)
    const reveal = () => shot.classList.remove("video-loading");
    const fail = () => {
      reveal();
      shot.classList.add("video-failed");
      status.innerHTML = `This video can't play here.<br><a href="https://www.youtube.com/watch?v=${vid}" target="_blank" rel="noopener">Watch on YouTube</a>`;
    };

    let YT;
    try { YT = await loadYouTubeApi(); } catch (_) { if (token === videoToken) fail(); return; }
    if (token !== videoToken || !shot.isConnected) return; // swiped away while loading

    player = new YT.Player(shot.querySelector(".yt-host > div"), {
      host: "https://www.youtube-nocookie.com",
      videoId: vid,
      width: "100%", height: "100%",
      playerVars: { autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, playsinline: 1, rel: 0 },
      events: {
        // Phones only auto-start embedded videos when muted, so start muted and offer sound.
        onReady: (e) => { e.target.mute(); e.target.playVideo(); },
        onStateChange: (e) => {
          if (token !== videoToken) return;
          // YouTube shows its title bar for the first few seconds of playback; stay behind the
          // screenshot until it has faded, so the video appears clean.
          if (e.data === YT.PlayerState.PLAYING && shot.classList.contains("video-loading")) setTimeout(() => { if (token === videoToken) reveal(); }, 3000);
          shot.classList.toggle("video-paused", e.data === YT.PlayerState.PAUSED || e.data === YT.PlayerState.ENDED);
        },
        onError: () => { if (token === videoToken) fail(); },
      },
    });
    shot.querySelector(".yt-host iframe")?.setAttribute("title", `${g.title} gameplay video`);
    // If it hasn't started after a while (slow network, autoplay blocked), show it anyway;
    // tapping then starts it.
    setTimeout(() => { if (token === videoToken) reveal(); }, 8000);

    tap.addEventListener("click", (e) => {
      if (!player?.getPlayerState || e.target.closest("a")) return;
      if (e.target.closest(".vt-sound")) {
        // Track it ourselves: YouTube reports the new mute state only after a short delay.
        muted = !muted;
        if (muted) player.mute(); else { player.unMute(); player.setVolume(80); }
        sound.innerHTML = muted ? `${ICON_SOUND_OFF}<span>Tap for sound</span>` : ICON_SOUND_ON;
        sound.setAttribute("aria-label", muted ? "Turn sound on" : "Turn sound off");
        sound.classList.toggle("on", !muted);
        return;
      }
      if (Date.now() - lastSwipeAt < 400) return;
      const st = player.getPlayerState();
      if (st === YT.PlayerState.PLAYING || st === YT.PlayerState.BUFFERING) player.pauseVideo();
      else player.playVideo();
    });
  }

  function hideVideo() {
    videoToken++;
    try { player?.destroy(); } catch (_) {}
    player = null;
    const shot = els.card.querySelector(".shot");
    if (!shot) return;
    shot.querySelectorAll(".yt-host, .video-tap").forEach((el) => el.remove());
    shot.classList.remove("video-on", "video-loading", "video-paused", "video-failed");
  }

  function loadShot(g, type) {
    const img = els.card.querySelector(".shot img");
    const ph = els.card.querySelector(".shot-placeholder");
    img.classList.remove("loaded");
    ph.textContent = "LOADING…";
    ph.hidden = false;
    img.onload = () => { img.classList.add("loaded"); ph.hidden = true; };
    img.onerror = () => {
      // fall back to the other screenshot type, then to a text placeholder
      const other = type === "Named_Snaps" ? "Named_Titles" : "Named_Snaps";
      if (!img.dataset.retried) { img.dataset.retried = "1"; img.src = thumbUrl(g, other); }
      else { ph.textContent = `NO SIGNAL\n${g.title}`; }
    };
    delete img.dataset.retried;
    img.src = thumbUrl(g, type);
  }

  // Warm the cache for the upcoming game so swipes feel instant.
  function preloadNext() {
    const id = bag[bag.length - 1];
    const g = id && GAMES.find((x) => x.id === id);
    if (g) new Image().src = thumbUrl(g, "Named_Snaps");
  }

  // Animate the old card out, then the new one in.
  let animating = false;
  function transition(direction) {
    const g = current();
    const card = els.card;
    if (!card.innerHTML.trim()) { render(g); return; }
    animating = true;
    const out = direction === "left" ? -1 : 1;
    card.classList.remove("dragging", "settle");
    card.classList.add("fly");
    card.style.transform = `translateX(${out * 120}%) rotate(${out * 14}deg)`;
    card.style.opacity = "0";
    setTimeout(() => {
      card.classList.remove("fly");
      card.style.transform = `translateX(${-out * 40}px) scale(.96)`;
      render(g);
      requestAnimationFrame(() => {
        card.classList.add("settle");
        card.style.transform = "";
        card.style.opacity = "";
        setTimeout(() => { card.classList.remove("settle"); animating = false; }, 300);
      });
    }, 260);
  }

  function applyPool({ keepCurrent } = {}) {
    pool = poolFor(filters);
    const n = pool.length;
    els.poolCount.innerHTML = n
      ? `<b>${n}</b> game${n === 1 ? "" : "s"} match your filters`
      : "";
    const count = activeFilterCount(filters);
    els.badge.hidden = !count;
    els.badge.textContent = count;

    els.empty.hidden = n > 0;
    els.card.hidden = n === 0;
    els.next.disabled = n === 0;
    els.share.disabled = n === 0;
    if (!n) { els.prev.disabled = true; return; }

    refillBag(current()?.id);
    const cur = current();
    if (!(keepCurrent && cur && matches(cur, filters))) {
      // drop history that no longer matches and show a fresh pick
      trail.length = 0; histIndex = -1;
      showNext();
    }
  }

  // ---------- swipe ----------
  (function setupSwipe() {
    const card = els.card;
    let startX = 0, startY = 0, dx = 0, active = false, decided = false, horizontal = false, pid = null;

    card.addEventListener("pointerdown", (e) => {
      if (animating || e.button > 0 || e.target.closest("a, button")) return;
      active = true; decided = false; horizontal = false; dx = 0; pid = e.pointerId;
      startX = e.clientX; startY = e.clientY;
    });

    card.addEventListener("pointermove", (e) => {
      if (!active || e.pointerId !== pid) return;
      const mx = e.clientX - startX, my = e.clientY - startY;
      if (!decided) {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        decided = true;
        horizontal = Math.abs(mx) > Math.abs(my);
        if (!horizontal) { active = false; return; }   // let the page scroll
        try { card.setPointerCapture(pid); } catch (_) { /* pointer already released/cancelled */ }
        card.classList.add("dragging");
      }
      dx = mx;
      // Dragging left with nothing to go back to: the card resists instead of following.
      const canBack = histIndex > 0;
      const shown = dx < 0 && !canBack ? dx * 0.25 : dx;
      card.style.transform = `translateX(${shown}px) rotate(${shown / 22}deg)`;
      const p = Math.min(Math.abs(dx) / 110, 1);
      card.querySelector(".stamp-next").style.opacity = dx > 0 ? p : 0;
      card.querySelector(".stamp-back").style.opacity = dx < 0 && canBack ? p : 0;
    });

    const end = () => {
      if (!active) return;
      active = false;
      card.classList.remove("dragging");
      card.querySelectorAll(".stamp").forEach((s) => (s.style.opacity = 0));
      if (!horizontal) return;
      lastSwipeAt = Date.now();
      const threshold = Math.min(110, card.offsetWidth * 0.25);
      // Right = new game, left = previous game. The card flies the way you threw it.
      const went = Math.abs(dx) > threshold && (dx > 0 ? (showNext("right"), true) : showPrev("left"));
      if (!went) {
        card.classList.add("settle");
        card.style.transform = "";
        setTimeout(() => card.classList.remove("settle"), 300);
      }
    };
    card.addEventListener("pointerup", end);
    card.addEventListener("pointercancel", end);
  })();

  // ---------- filter drawer ----------
  function countFor(key, value) {
    // how many games would match if this chip were the only one in its group
    const f = clone(draft);
    f[key] = [value];
    return poolFor(f).length;
  }

  function renderDrawer() {
    els.consoleChips.innerHTML = ALL_CONSOLES.map((k) =>
      `<button type="button" class="chip" data-key="consoles" data-val="${k}" aria-pressed="${draft.consoles.includes(k)}">${esc(CONSOLES[k].name)}<span class="n">${countFor("consoles", k)}</span></button>`
    ).join("");
    els.genreChips.innerHTML = ALL_GENRES.map((g) =>
      `<button type="button" class="chip" data-key="genres" data-val="${esc(g)}" aria-pressed="${draft.genres.includes(g)}">${esc(g)}<span class="n">${countFor("genres", g)}</span></button>`
    ).join("");

    els.yearMin.value = draft.yearFrom;
    els.yearMax.value = draft.yearTo;
    els.minRating.value = draft.minRating;
    updateRangeUI();
  }

  function updateRangeUI() {
    els.yearOut.textContent = `${draft.yearFrom} – ${draft.yearTo}`;
    const span = YEAR_MAX - YEAR_MIN || 1;
    els.yearFill.style.left = `${((draft.yearFrom - YEAR_MIN) / span) * 100}%`;
    els.yearFill.style.right = `${100 - ((draft.yearTo - YEAR_MIN) / span) * 100}%`;
    els.ratingOut.textContent = draft.minRating > 0 ? `${draft.minRating.toFixed(1)}+` : "Any";
    const n = poolFor(draft).length;
    els.apply.textContent = n ? `Show ${n} game${n === 1 ? "" : "s"}` : "No matches";
    els.apply.disabled = n === 0;
  }

  [els.yearMin, els.yearMax].forEach((r) => { r.min = YEAR_MIN; r.max = YEAR_MAX; r.step = 1; });

  els.yearMin.addEventListener("input", () => {
    draft.yearFrom = Math.min(+els.yearMin.value, draft.yearTo);
    els.yearMin.value = draft.yearFrom;
    renderDrawer();
  });
  els.yearMax.addEventListener("input", () => {
    draft.yearTo = Math.max(+els.yearMax.value, draft.yearFrom);
    els.yearMax.value = draft.yearTo;
    renderDrawer();
  });
  els.minRating.addEventListener("input", () => {
    draft.minRating = +els.minRating.value;
    renderDrawer();
  });

  els.drawer.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (chip) {
      const key = chip.dataset.key;
      const full = key === "consoles" ? ALL_CONSOLES : ALL_GENRES;
      const v = chip.dataset.val;
      let list = draft[key];
      if (list.length === full.length) {
        list = [v];                       // everything on → tap picks just this one
      } else {
        const i = list.indexOf(v);
        i >= 0 ? list.splice(i, 1) : list.push(v);
        if (!list.length) list = [...full]; // nothing left → back to all
      }
      draft[key] = list;
      renderDrawer();
      return;
    }
    const all = e.target.closest("[data-toggle-all]");
    if (all) {
      const key = all.dataset.toggleAll;
      const full = key === "consoles" ? ALL_CONSOLES : ALL_GENRES;
      draft[key] = draft[key].length === full.length ? [] : [...full];
      renderDrawer();
    }
  });

  let lastFocus = null;
  function openDrawer() {
    draft = clone(filters);
    renderDrawer();
    lastFocus = document.activeElement;
    els.drawer.hidden = false;
    els.scrim.hidden = false;
    document.body.style.overflow = "hidden";
    $("closeFilters").focus();
  }
  function closeDrawer() {
    els.drawer.hidden = true;
    els.scrim.hidden = true;
    document.body.style.overflow = "";
    lastFocus?.focus?.();
  }

  $("openFilters").addEventListener("click", openDrawer);
  $("closeFilters").addEventListener("click", closeDrawer);
  els.scrim.addEventListener("click", closeDrawer);
  $("resetFilters").addEventListener("click", () => { draft = defaults(); renderDrawer(); });
  els.apply.addEventListener("click", () => {
    filters = clone(draft);
    saveFilters();
    closeDrawer();
    applyPool({ keepCurrent: true });
  });
  $("emptyReset").addEventListener("click", () => {
    filters = defaults(); saveFilters(); applyPool();
  });

  // ---------- controls ----------
  els.next.addEventListener("click", () => !animating && showNext("right"));
  els.prev.addEventListener("click", () => !animating && showPrev("left"));
  els.share.addEventListener("click", async () => {
    const url = location.href;
    try {
      if (navigator.share && matchMedia("(pointer: coarse)").matches) {
        await navigator.share({ title: current()?.title, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      toast("Link copied!");
    } catch (_) { toast("Couldn't copy link"); }
  });

  document.addEventListener("keydown", (e) => {
    if (!els.drawer.hidden) { if (e.key === "Escape") closeDrawer(); return; }
    if (e.target.closest("input, textarea")) return;
    if (animating || !pool.length) return;
    if (e.key === "ArrowRight" || e.key === " ") { e.preventDefault(); showNext("right"); }
    else if (e.key === "ArrowLeft" || e.key === "Backspace") { e.preventDefault(); showPrev("left"); }
  });

  let toastTimer;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (els.toast.hidden = true), 1800);
  }

  document.getElementById("credits").innerHTML = dataSource === "launchbox"
    ? 'Game data and ratings from the <a href="https://gamesdb.launchbox-app.com" target="_blank" rel="noopener">LaunchBox Games Database</a> · Screenshots from <a href="https://github.com/libretro-thumbnails" target="_blank" rel="noopener">libretro-thumbnails</a>'
    : 'Screenshots from <a href="https://github.com/libretro-thumbnails" target="_blank" rel="noopener">libretro-thumbnails</a> · Ratings are curated estimates';

  // ---------- boot ----------
  // A shared link (#game-id) opens that game first.
  const linked = GAMES.find((g) => g.id === decodeURIComponent(location.hash.slice(1)));
  if (linked) {
    if (!matches(linked, filters)) filters = defaults();
    trail.push(linked);
    histIndex = 0;
    pool = poolFor(filters);
    applyPool({ keepCurrent: true });
    render(linked);
    bag = bag.filter((id) => id !== linked.id);
  } else {
    applyPool();
  }
})();
