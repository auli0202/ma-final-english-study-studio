/* ============================================================================
   MA Final English — Interactive Study Studio (SPA Engine)
   Works offline on file:// AND over http:// using lazy <script> data modules
   ============================================================================ */

(() => {
  "use strict";

  const MANIFEST = window.MA_MANIFEST;
  if (!MANIFEST) {
    document.getElementById("mainContent").innerHTML =
      '<div class="loading-state"><p>Could not load <code>data/manifest.js</code>. Please keep all website files in the same folder.</p></div>';
    return;
  }

  const STORAGE_KEY = "ma_english_studio_v1";
  const THEMES = ["paper", "light", "sepia", "dark"];
  const DEFAULT_PREFS = {
    theme: "paper",
    font: "serif",
    size: 17,
    leading: "comfortable",
    width: "balanced",
    vocab: "inline",
    selfTest: false,
  };

  const DEFAULT_STATE = {
    prefs: { ...DEFAULT_PREFS },
    completedChapters: {},   // slug -> timestamp
    understood: {},          // itemId -> true
    bookmarks: {},           // itemId -> { slug, title, sec, num, q, aPreview, ts }
    chapterBookmarks: {},    // slug -> true
    notes: {},               // itemId -> { slug, title, q, text, ts }
    highlights: {},          // slug -> [ { itemId, text, color } ]
    vocabMastered: {},       // lowercaseWord -> true
    vocabStarred: {},        // lowercaseWord -> true
    vocabSrs: {},            // lowercaseWord -> { box: 1..4, due: ms, reps, lapses, last }
    vocabGoal: 20,           // daily words goal
    vocabDailyLog: {},       // 'YYYY-MM-DD' -> count
    vocabStreak: { count: 0, best: 0, lastDate: "" },
    customRatings: {},       // itemId -> 2..5
    lastRead: null,          // { slug, title, scrollPct, ts }
    streak: { count: 0, lastDate: "" },
    timerToday: { date: "", count: 0 },
  };

  // Runtime caches
  const chapterCache = new Map();
  const chapterPending = new Map();
  let searchIndex = null;
  let searchLoading = null;
  let vocabBank = null;
  let vocabLoading = null;

  let currentRoute = { view: "library", slug: null, hashItem: null };
  let currentChapter = null;
  let activeSectionFilter = "all";
  let readerMinRating = 0;      // 0=all, 3=3+, 4=4+, 5=5 only
  let readerSortMode = "default"; // default | rating-desc | rating-asc
  let activeDrawerTab = "toc";
  let libraryFilter = "all";
  let searchFilter = "all";
  let activeSpeakingId = null;
  let activeNoteTarget = null;
  let lastScrollSave = 0;

  // Pomodoro state
  let timerDuration = 25 * 60;
  let timerRemaining = 25 * 60;
  let timerMode = "Focus Session";
  let timerInterval = null;

  // Vocab Studio state
  let vocabMode = "learn"; // learn | list | cards | quiz | progress
  let vocabSubject = "all";
  let vocabSearchQuery = "";
  let vocabListLimit = 60;
  let vocabDeck = [];
  let vocabIdx = 0;
  let vocabFlipped = false;
  let srsQueue = [];
  let srsHistory = [];
  let srsReveal = true;
  let srsSessionStats = { done: 0, good: 0, again: 0, total: 0, finished: false };
  let quizState = { score: 0, total: 0, streak: 0, bestStreak: 0, current: null, answered: false, options: [], lastCorrect: null };

  // Spotlight word
  let spotlightWord = null;

  // ---------- Storage & Helpers ----------
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredCloneSafe(DEFAULT_STATE);
      const parsed = JSON.parse(raw);
      return {
        ...structuredCloneSafe(DEFAULT_STATE),
        ...parsed,
        prefs: { ...DEFAULT_PREFS, ...(parsed.prefs || {}) },
        streak: { ...DEFAULT_STATE.streak, ...(parsed.streak || {}) },
        timerToday: { ...DEFAULT_STATE.timerToday, ...(parsed.timerToday || {}) },
      };
    } catch {
      return structuredCloneSafe(DEFAULT_STATE);
    }
  }
  function structuredCloneSafe(o) {
    return JSON.parse(JSON.stringify(o));
  }
  let state = loadState();
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      toast("Storage limit reached — export a backup from Progress.");
    }
  }
  function todayStr() {
    return new Date().toISOString().slice(0, 10);
  }
  function touchStreak() {
    const t = todayStr();
    if (state.streak.lastDate === t) return;
    const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    state.streak.count = state.streak.lastDate === yest ? state.streak.count + 1 : 1;
    state.streak.lastDate = t;
    saveState();
  }
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function escRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  function toast(msg) {
    const stack = document.getElementById("toastStack");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transform = "translateY(8px)";
      el.style.transition = "200ms ease";
      setTimeout(() => el.remove(), 220);
    }, 2400);
  }
  function getChapterMeta(slug) {
    return MANIFEST.chapters.find((c) => c.slug === slug);
  }
  function getSubjectMeta(key) {
    return MANIFEST.subjects.find((s) => s.key === key);
  }

  // ---------- Lazy Script Data Loaders (file:// safe!) ----------
  function injectScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => { s.remove(); resolve(); };
      s.onerror = () => { s.remove(); reject(new Error("Failed to load " + src)); };
      document.head.appendChild(s);
    });
  }

  window.__MA_CHAPTER_LOAD__ = (slug, payload) => {
    chapterCache.set(slug, payload);
    const waiters = chapterPending.get(slug);
    if (waiters) {
      waiters.forEach((fn) => fn.resolve(payload));
      chapterPending.delete(slug);
    }
  };
  const CACHE_VER = "20261226-clean2";
  function loadChapter(slug) {
    if (chapterCache.has(slug)) return Promise.resolve(chapterCache.get(slug));
    return new Promise((resolve, reject) => {
      const arr = chapterPending.get(slug) || [];
      arr.push({ resolve, reject });
      chapterPending.set(slug, arr);
      if (arr.length === 1) {
        injectScript(`data/chapters/${slug}.js?v=${CACHE_VER}`).catch((err) => {
          const w = chapterPending.get(slug) || [];
          chapterPending.delete(slug);
          w.forEach((fn) => fn.reject(err));
        });
      }
    });
  }

  let searchResolvers = [];
  window.__MA_SEARCH_LOAD__ = (entries) => {
    searchIndex = entries;
    searchResolvers.forEach((r) => r(entries));
    searchResolvers = [];
  };
  function loadSearchIndex() {
    if (searchIndex) return Promise.resolve(searchIndex);
    if (!searchLoading) {
      searchLoading = new Promise((resolve, reject) => {
        searchResolvers.push(resolve);
        injectScript(`data/search_index.js?v=${CACHE_VER}`).catch(reject);
      });
    }
    return searchLoading;
  }

  let vocabResolvers = [];
  window.__MA_VOCAB_LOAD__ = (items) => {
    vocabBank = items;
    vocabResolvers.forEach((r) => r(items));
    vocabResolvers = [];
  };
  function loadVocabBank() {
    if (vocabBank) return Promise.resolve(vocabBank);
    if (!vocabLoading) {
      vocabLoading = new Promise((resolve, reject) => {
        vocabResolvers.push(resolve);
        injectScript(`data/vocab_bank.js?v=${CACHE_VER}`).catch(reject);
      });
    }
    return vocabLoading;
  }

  // ---------- Preferences Application ----------
  function applyPrefs() {
    const p = state.prefs;
    const html = document.documentElement;
    html.dataset.theme = p.theme;
    html.dataset.font = p.font;
    html.dataset.leading = p.leading;
    html.dataset.width = p.width;
    html.dataset.vocab = p.vocab;
    html.style.setProperty("--reader-size", `${p.size}px`);

    // Sync popover UI buttons
    document.querySelectorAll("[data-set-theme]").forEach((b) => b.classList.toggle("active", b.dataset.setTheme === p.theme));
    document.querySelectorAll("[data-set-font]").forEach((b) => b.classList.toggle("active", b.dataset.setFont === p.font));
    document.querySelectorAll("[data-set-leading]").forEach((b) => b.classList.toggle("active", b.dataset.setLeading === p.leading));
    document.querySelectorAll("[data-set-width]").forEach((b) => b.classList.toggle("active", b.dataset.setWidth === p.width));
    document.querySelectorAll("[data-set-vocab]").forEach((b) => b.classList.toggle("active", b.dataset.setVocab === p.vocab));
    const slider = document.getElementById("fontSizeSlider");
    if (slider) slider.value = p.size;
    const lbl = document.getElementById("fontSizeLabel");
    if (lbl) lbl.textContent = `${p.size}px`;
    const st = document.getElementById("toggleSelfTest");
    if (st) st.checked = !!p.selfTest;

    // Reflect self-test on existing cards
    document.querySelectorAll(".qa-card").forEach((card) => {
      if (p.selfTest) card.classList.add("masked");
      else card.classList.remove("masked");
    });
  }

  function updateNavBadges() {
    const savedCount = Object.keys(state.bookmarks).length + Object.keys(state.notes).length;
    document.getElementById("navSavedCount").textContent = savedCount;
    const pct = Math.round((Object.keys(state.completedChapters).length / MANIFEST.chapters.length) * 100);
    document.getElementById("navProgressPct").textContent = `${pct}%`;
    document.getElementById("navVocabCount").textContent = `${(MANIFEST.stats.vocabUnique / 1000).toFixed(1)}k`;
  }

  // ---------- Left Sidebar Tree ----------
  function renderSidebarTree(filterText = "") {
    const wrap = document.getElementById("sidebarTree");
    const q = filterText.trim().toLowerCase();
    const parts = [];
    for (const s of MANIFEST.subjects) {
      const chs = MANIFEST.chapters.filter((c) => c.subjectKey === s.key);
      const filtered = q
        ? chs.filter((c) => c.title.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.code.includes(q))
        : chs;
      if (!filtered.length) continue;
      const containsActive = currentRoute.slug && filtered.some((c) => c.slug === currentRoute.slug);
      const isOpen = !!q || containsActive || s.order <= 2;
      parts.push(`
        <div class="tree-subj ${isOpen ? "open" : ""}" data-subj="${esc(s.key)}">
          <button type="button" class="tree-subj-btn">
            <span class="tree-dot" style="background:${s.color}"></span>
            <span>${esc(s.name)}</span>
            <span class="tree-caret">&#9654;</span>
          </button>
          <div class="tree-chapters">
            ${filtered.map((c) => {
              const active = currentRoute.slug === c.slug;
              const done = !!state.completedChapters[c.slug];
              const tag = c.kind === "short-notes" ? '<span class="t-tag">SN</span>' : c.kind === "prev-questions" ? '<span class="t-tag">PQ</span>' : "";
              return `<a class="tree-ch ${active ? "active" : ""}" href="#/read/${c.slug}" title="${esc(c.title)}">
                <span class="t-label">${esc(c.title)}</span>
                ${tag}
                ${done ? '<span class="t-check">&#10003;</span>' : ""}
              </a>`;
            }).join("")}
          </div>
        </div>
      `);
    }
    wrap.innerHTML = parts.join("") || '<p class="drawer-empty">No matching chapters.</p>';
    wrap.querySelectorAll(".tree-subj-btn").forEach((btn) => {
      btn.addEventListener("click", () => btn.closest(".tree-subj").classList.toggle("open"));
    });
  }

  function updateActiveNav() {
    document.querySelectorAll(".nav-link").forEach((el) => {
      el.classList.toggle("active", el.dataset.nav === currentRoute.view);
    });
    document.getElementById("btnTopVocab")?.classList.toggle("active", currentRoute.view === "vocab");
  }

  // ---------- Routing ----------
  function parseHash() {
    const raw = (location.hash || "#/").replace(/^#/, "");
    if (raw.startsWith("/read/")) {
      const rest = raw.slice(6);
      const [slug, itemPart] = rest.split("::");
      return { view: "read", slug: slug.split("?")[0], hashItem: itemPart || null };
    }
    if (raw.startsWith("/vocab")) return { view: "vocab", slug: null, hashItem: null };
    if (raw.startsWith("/saved")) return { view: "saved", slug: null, hashItem: null };
    if (raw.startsWith("/progress")) return { view: "progress", slug: null, hashItem: null };
    return { view: "library", slug: null, hashItem: null };
  }

  async function navigate() {
    stopSpeech();
    closeMobileSidebars();
    currentRoute = parseHash();
    updateActiveNav();
    updateNavBadges();
    renderSidebarTree(document.getElementById("sidebarSearch").value);
    document.getElementById("readProgressBar").style.width = "0%";

    if (currentRoute.view === "library") {
      currentChapter = null;
      document.body.classList.add("right-collapsed");
      renderLibraryView();
      renderDrawerDefault();
      window.scrollTo({ top: 0 });
    } else if (currentRoute.view === "read") {
      document.body.classList.remove("right-collapsed");
      await renderReaderView(currentRoute.slug, currentRoute.hashItem);
    } else if (currentRoute.view === "vocab") {
      currentChapter = null;
      document.body.classList.add("right-collapsed");
      await renderVocabStudio();
      renderDrawerDefault();
      window.scrollTo({ top: 0 });
    } else if (currentRoute.view === "saved") {
      currentChapter = null;
      document.body.classList.add("right-collapsed");
      renderSavedView();
      renderDrawerDefault();
      window.scrollTo({ top: 0 });
    } else if (currentRoute.view === "progress") {
      currentChapter = null;
      document.body.classList.add("right-collapsed");
      renderProgressView();
      renderDrawerDefault();
      window.scrollTo({ top: 0 });
    }
  }

  function closeMobileSidebars() {
    document.body.classList.remove("left-mobile-open", "right-mobile-open", "drawer-open-lock");
    document.getElementById("sidebarBackdrop").hidden = true;
  }

  // ---------- 1. LIBRARY DASHBOARD ----------
  function pickSpotlightWord() {
    if (vocabBank && vocabBank.length) {
      spotlightWord = vocabBank[Math.floor(Math.random() * vocabBank.length)];
    } else {
      spotlightWord = {
        w: "Procrastination",
        e: "delaying action",
        b: "গড়িমসি বা দীর্ঘসূত্রতা",
        ct: "Hamlet",
        c: "02_william_shakespeare_01_hamlet",
      };
    }
  }

  function renderLibraryView() {
    const main = document.getElementById("mainContent");
    const doneCount = Object.keys(state.completedChapters).length;
    const totalCh = MANIFEST.chapters.length;
    const overallPct = Math.round((doneCount / totalCh) * 100);
    const last = state.lastRead && getChapterMeta(state.lastRead.slug);

    if (!spotlightWord) pickSpotlightWord();

    const subjectsHtml = MANIFEST.subjects.map((s) => {
      let chs = MANIFEST.chapters.filter((c) => c.subjectKey === s.key);
      if (libraryFilter === "chapter") chs = chs.filter((c) => c.kind === "chapter");
      else if (libraryFilter === "short-notes") chs = chs.filter((c) => c.kind === "short-notes");
      else if (libraryFilter === "prev-questions") chs = chs.filter((c) => c.kind === "prev-questions");
      else if (libraryFilter === "unread") chs = chs.filter((c) => !state.completedChapters[c.slug]);
      else if (libraryFilter === "done") chs = chs.filter((c) => !!state.completedChapters[c.slug]);
      else if (libraryFilter === "bookmarked") chs = chs.filter((c) => !!state.chapterBookmarks[c.slug]);
      if (!chs.length) return "";

      const allSubjChs = MANIFEST.chapters.filter((c) => c.subjectKey === s.key);
      const subjDone = allSubjChs.filter((c) => !!state.completedChapters[c.slug]).length;

      return `
        <section class="subject-block">
          <div class="subject-header">
            <div class="subject-title-wrap">
              <span class="subject-code-pill" style="background:${s.color}">${esc(s.code)}</span>
              <div>
                <h2>${esc(s.name)} <span style="font-size:15px;font-weight:500;color:var(--ink-3);font-family:var(--font-bn)">· ${esc(s.bn)}</span></h2>
                <small>${esc(s.desc)}</small>
              </div>
            </div>
            <span class="subject-progress-label">${subjDone}/${allSubjChs.length} Completed</span>
          </div>
          <div class="card-grid">
            ${chs.map((c) => {
              const isDone = !!state.completedChapters[c.slug];
              const badge = c.kind === "short-notes"
                ? '<span class="card-kind-badge sn">Short Notes</span>'
                : c.kind === "prev-questions"
                  ? '<span class="card-kind-badge pq">2015–2022 PYQ</span>'
                  : `<span class="card-kind-badge">Ch. ${c.order}</span>`;
              return `
                <a class="chapter-card" href="#/read/${c.slug}">
                  <div class="card-thumb-wrap">
                    <img src="${esc(c.illustration)}" alt="${esc(c.title)}" loading="lazy" />
                    ${badge}
                    ${isDone ? '<span class="card-done-badge" title="Completed">&#10003;</span>' : ""}
                  </div>
                  <div class="card-body">
                    <h3>${esc(c.title)}</h3>
                    <p class="card-preview">${esc(c.summaryPreview)}</p>
                    <div class="card-meta">
                      <span>${c.questionCount} Q&amp;As · ${c.vocabCount} words</span>
                      <span>${c.readingMins} min read</span>
                    </div>
                  </div>
                </a>
              `;
            }).join("")}
          </div>
        </section>
      `;
    }).join("");

    main.innerHTML = `
      <div class="lib-container">
        <section class="hero-card">
          <div>
            <span class="hero-eyebrow">&#128218; National University · MA Final English</span>
            <h1>Your Calm, Beautiful Exam Study Studio</h1>
            <p>Read every chapter with exam-ready summaries, simple English answers, inline <strong>বাংলা শব্দার্থ</strong>, blur-quiz vocabulary practice, self-test mode, highlights, notes, and read-aloud audio — all 100% offline.</p>
            <div class="hero-actions">
              <a class="hero-btn-primary" href="#/read/${last ? last.slug : MANIFEST.chapters[0].slug}">
                ${last ? `Continue: ${esc(last.title)}` : "Start Reading Chaucer →"}
              </a>
              <a class="hero-btn-ghost" href="#/vocab">Practice Flashcards</a>
              <button type="button" class="hero-btn-ghost" id="heroOpenSearch">Search 3,516 Q&amp;As</button>
            </div>
          </div>
          <div class="hero-stats">
            <div class="stat-tile"><strong>${MANIFEST.stats.subjects}</strong><span>Subjects (311101–13)</span></div>
            <div class="stat-tile"><strong>${MANIFEST.stats.chapters}</strong><span>Illustrated Guides</span></div>
            <div class="stat-tile"><strong>${MANIFEST.stats.questions.toLocaleString()}</strong><span>Questions &amp; Answers</span></div>
            <div class="stat-tile"><strong>${MANIFEST.stats.vocabUnique.toLocaleString()}</strong><span>বাংলা Vocab Glosses</span></div>
          </div>
        </section>

        <section class="spotlight-grid">
          <div class="spot-card">
            <span class="spot-label">&#128214; ${last ? "Continue Where You Left Off" : "Overall Study Progress"}</span>
            ${last ? `
              <div class="continue-inner">
                <img class="continue-thumb" src="${esc(last.illustration)}" alt="" />
                <div class="continue-meta" style="flex:1;min-width:0">
                  <h3>${esc(last.title)}</h3>
                  <p>${esc(last.subjectName)} · ${last.questionCount} Q&amp;As · ${overallPct}% course done</p>
                  <div class="mini-progress"><span style="width:${Math.max(4, state.lastRead.scrollPct || 0)}%"></span></div>
                </div>
                <a class="btn-primary" href="#/read/${last.slug}">Open</a>
              </div>
            ` : `
              <div class="continue-inner">
                <div class="continue-meta" style="flex:1">
                  <h3>${doneCount} of ${totalCh} guides completed (${overallPct}%)</h3>
                  <p>Daily Streak: ${state.streak.count} day${state.streak.count === 1 ? "" : "s"} · Bookmark questions &amp; highlight key exam points.</p>
                  <div class="mini-progress"><span style="width:${overallPct}%"></span></div>
                </div>
              </div>
            `}
          </div>

          <div class="spot-card">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span class="spot-label">&#10024; Quick Vocabulary Spotlight</span>
              <button type="button" class="text-btn" id="btnShuffleWord">Shuffle ↻</button>
            </div>
            <div class="wotd-row">
              <span class="wotd-word" id="wotdWord">${esc(spotlightWord.w)}</span>
              <span class="wotd-bn" id="wotdBn">${esc(spotlightWord.b)}</span>
            </div>
            <div class="wotd-meanings" id="wotdEn">
              Simple English: <strong>${esc(spotlightWord.e)}</strong> · <a href="#/read/${spotlightWord.c}" style="color:var(--primary);text-decoration:underline">${esc(spotlightWord.ct)}</a>
            </div>
          </div>
        </section>

        <div class="filter-bar">
          <div class="pill-group">
            ${[
              ["all", "All Guides (48)"],
              ["chapter", "Chapters (34)"],
              ["short-notes", "Short Notes (7)"],
              ["prev-questions", "2015–2022 PYQ (7)"],
              ["bookmarked", "Bookmarked"],
              ["unread", "Unread"],
              ["done", "Completed"],
            ].map(([k, lbl]) => `<button type="button" class="chip-btn ${libraryFilter === k ? "active" : ""}" data-lfilter="${k}">${lbl}</button>`).join("")}
          </div>
        </div>

        ${subjectsHtml || '<div class="loading-state"><p>No guides match this filter yet.</p></div>'}
      </div>
    `;

    document.getElementById("heroOpenSearch")?.addEventListener("click", openSearchModal);
    document.getElementById("btnShuffleWord")?.addEventListener("click", async () => {
      if (!vocabBank) await loadVocabBank();
      pickSpotlightWord();
      document.getElementById("wotdWord").textContent = spotlightWord.w;
      document.getElementById("wotdBn").textContent = spotlightWord.b;
      document.getElementById("wotdEn").innerHTML = `Simple English: <strong>${esc(spotlightWord.e)}</strong> · <a href="#/read/${spotlightWord.c}" style="color:var(--primary);text-decoration:underline">${esc(spotlightWord.ct)}</a>`;
    });
    main.querySelectorAll("[data-lfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        libraryFilter = btn.dataset.lfilter;
        renderLibraryView();
      });
    });

    // Silently warm vocab bank for next shuffle
    if (!vocabBank) loadVocabBank().catch(() => {});
  }

  // ---------- 2. READER VIEW ----------
  async function renderReaderView(slug, hashItem = null) {
    const main = document.getElementById("mainContent");
    const meta = getChapterMeta(slug);
    if (!meta) {
      main.innerHTML = '<div class="loading-state"><p>Chapter not found. <a href="#/" style="color:var(--primary);text-decoration:underline">Return to Library</a></p></div>';
      return;
    }

    main.innerHTML = `<div class="loading-state"><div class="spinner"></div><p>Opening <strong>${esc(meta.title)}</strong>…</p></div>`;

    let ch;
    try {
      ch = await loadChapter(slug);
    } catch {
      main.innerHTML = '<div class="loading-state"><p>Failed to load chapter data.</p></div>';
      return;
    }

    currentChapter = ch;
    activeSectionFilter = "all";
    readerMinRating = 0;
    readerSortMode = "default";
    touchStreak();

    const idx = MANIFEST.chapters.findIndex((c) => c.slug === slug);
    const prevCh = idx > 0 ? MANIFEST.chapters[idx - 1] : null;
    const nextCh = idx < MANIFEST.chapters.length - 1 ? MANIFEST.chapters[idx + 1] : null;
    const isDone = !!state.completedChapters[slug];
    const isBmCh = !!state.chapterBookmarks[slug];

    // Save last read
    state.lastRead = { slug, title: ch.title, scrollPct: 0, ts: Date.now() };
    saveState();

    state.customRatings = state.customRatings || {};
    const getRating = (item) => Number(state.customRatings[item.id] || item.rating || 3);
    const rateLabel = (r) => r >= 5 ? "Must Read" : r === 4 ? "Very Imp" : r === 3 ? "Important" : "Detail";
    const starsStr = (r) => "★".repeat(r) + "☆".repeat(Math.max(0, 5 - r));

    const sectionsHtml = ch.sections.map((sec) => {
      const itemsHtml = sec.items.map((item, origIdx) => {
        const bm = !!state.bookmarks[item.id];
        const ok = !!state.understood[item.id];
        const note = state.notes[item.id];
        const masked = state.prefs.selfTest ? "masked" : "";
        const r = getRating(item);
        const pyqTag = item.pyqHits > 0 ? `<span class="rate-pyq-tag">Board PYQ ×${item.pyqHits}</span>` : "";
        return `
          <article class="qa-card ${ok ? "understood" : ""} ${bm ? "is-bookmarked" : ""} ${masked}" id="item-${esc(item.id)}" data-item-id="${esc(item.id)}" data-sec-id="${esc(sec.id)}" data-rating="${r}" data-orig-idx="${origIdx}">
            <div class="q-rate-row">
              ${item.subPart ? `<span class="qa-subtag" style="margin:0">${esc(item.subPart)}</span>` : ""}
              <button type="button" class="rate-badge r${r}" data-act="rate" title="Click to change personal importance rating (2–5★)">
                <span class="rate-stars">${starsStr(r)}</span>
                <span>${rateLabel(r)}</span>
              </button>
              ${pyqTag}
            </div>
            <div class="qa-header">
              ${item.num ? `<span class="qa-num">${esc(item.num)}</span>` : ""}
              <h3 class="qa-title">${item.qHtml}</h3>
            </div>
            <div class="qa-answer-wrap">
              <div class="qa-answer-body">${item.aHtml}</div>
              <button type="button" class="reveal-overlay-btn" data-act="reveal">Show Answer · উত্তর দেখুন</button>
            </div>
            ${note ? `<div class="qa-note-box"><strong>Note:</strong><span>${esc(note.text)}</span></div>` : ""}
            <div class="qa-tools" role="group" aria-label="Question actions">
              <button type="button" class="qa-tool-btn" data-act="speak" title="Read answer aloud" aria-label="Read aloud">🔊</button>
              <button type="button" class="qa-tool-btn ${ok ? "active-ok" : ""}" data-act="ok" title="Mark understood" aria-label="Mark understood">&#10003;</button>
              <button type="button" class="qa-tool-btn ${bm ? "active-bm" : ""}" data-act="bm" title="Bookmark question" aria-label="Bookmark">${bm ? "★" : "☆"}</button>
              <button type="button" class="qa-tool-btn" data-act="note" title="Add/edit personal note" aria-label="Add note">&#9998;</button>
              <button type="button" class="qa-tool-btn" data-act="copy" title="Copy answer" aria-label="Copy answer">&#10697;</button>
            </div>
          </article>
        `;
      }).join("");

      return `
        <section class="reader-section" id="${esc(sec.id)}" data-sec-type="${esc(sec.type)}">
          <div class="reader-section-head">
            <h2>${esc(sec.title)}</h2>
            <span class="sec-count">${sec.count} item${sec.count === 1 ? "" : "s"}</span>
          </div>
          ${itemsHtml}
        </section>
      `;
    }).join("");

    main.innerHTML = `
      <div class="reader-wrap">
        <nav class="reader-breadcrumb" aria-label="Breadcrumb">
          <a href="#/">Library</a> <span>›</span>
          <span>${esc(ch.subjectName)} (${esc(ch.paperCode)})</span> <span>›</span>
          <strong>${esc(ch.title)}</strong>
        </nav>

        <header class="chapter-header-card">
          <div class="ch-eyebrow">
            <span class="badge-paper">Paper ${esc(ch.paperCode)}</span>
            <span class="badge-meta">${ch.questionCount} Q&amp;As</span>
            <span class="badge-meta">${ch.vocabCount} Vocab Words</span>
            <span class="badge-meta">~${ch.readingMins} min read</span>
            ${ch.bookPages ? `<span class="badge-meta">Book pp. ${esc(ch.bookPages)}</span>` : ""}
          </div>
          <h1>${esc(ch.title)}</h1>
          <div class="ch-vocab-legend">
            Tip: <strong>difficult word</strong> <span class="vocab"><span class="vocab-eng">simple English</span><span class="vocab-sep">/</span><span class="vocab-bn">সহজ বাংলা</span></span> — select any text to highlight, or press <strong>Aa</strong> for Blur Quiz mode.
          </div>
          <div class="ch-actions">
            <button type="button" class="btn-secondary ${isDone ? "active" : ""}" id="btnToggleDone">
              ${isDone ? "&#10003; Completed" : "Mark Chapter Complete"}
            </button>
            <button type="button" class="btn-secondary ${isBmCh ? "bookmarked" : ""}" id="btnToggleChBm">
              ${isBmCh ? "★ Saved" : "☆ Save Chapter"}
            </button>
            <button type="button" class="btn-secondary" id="btnToggleSelfTestQuick">
              ${state.prefs.selfTest ? "Show All Answers" : "Self-Test Mode"}
            </button>
            ${location.protocol === "file:" ? `<a class="btn-secondary" href="${esc(ch.pdfUrl)}" target="_blank" rel="noopener">Open PDF &#8599;</a>` : ""}
            <button type="button" class="btn-secondary" id="btnPrintCh">${location.protocol === "file:" ? "Print" : "Print / Save PDF"}</button>
          </div>
        </header>

        <div class="section-tabs-bar" id="sectionTabsBar">
          <button type="button" class="sec-tab active" data-sec="all">All Sections</button>
          ${ch.summaryHtml ? `<button type="button" class="sec-tab" data-sec="summary-card">Summary</button>` : ""}
          ${ch.sections.map((s) => {
            const short = s.title.replace(/^Examination Year:\s*/i, "").replace(/:.*/, "");
            return `<button type="button" class="sec-tab" data-sec="${esc(s.id)}">${esc(short)} <small>${s.count}</small></button>`;
          }).join("")}
        </div>

        ${ch.summaryHtml ? `
          <section class="summary-card" id="summary-card">
            <div class="summary-card-head">
              <div>
                <h2>Exam-Ready Summary</h2>
                <small>পরীক্ষায় লেখার মতো সহজ সারসংক্ষেপ ও মূল পয়েন্ট</small>
              </div>
              <button type="button" class="btn-secondary" id="btnSpeakSummary">🔊 Listen</button>
            </div>
            ${ch.illustration ? `
              <figure class="summary-illustration" id="sumIllustrationFig" title="Click to enlarge">
                <img src="${esc(ch.illustration)}" alt="${esc(ch.title)} illustration" />
                <figcaption>Visual Study Aid — ${esc(ch.title)} (${ch.illustrationType === "ai" ? "AI Editorial Illustration" : "Vector Illustration"}) · Click to zoom</figcaption>
              </figure>
            ` : ""}
            <div class="summary-prose" id="summaryProse">${ch.summaryHtml}</div>
          </section>
        ` : ""}

        <div class="rating-bar" id="ratingBar">
          <div class="rating-bar-pills">
            <span style="font-size:12px;font-weight:700;color:var(--ink-2);margin-right:2px">Importance:</span>
            <button type="button" class="chip-btn active" data-rmin="0">All</button>
            <button type="button" class="chip-btn" data-rmin="5">★★★★★ Must Read</button>
            <button type="button" class="chip-btn" data-rmin="4">★★★★+ High</button>
            <button type="button" class="chip-btn" data-rmin="3">★★★+ Core</button>
          </div>
          <select id="readerSortSel" aria-label="Sort questions by importance">
            <option value="default">Sort: Default Order</option>
            <option value="rating-desc">Sort: Most Important First (5★ → 2★)</option>
            <option value="rating-asc">Sort: Least Important First (2★ → 5★)</option>
          </select>
        </div>

        <div id="sectionsContainer">${sectionsHtml}</div>

        <nav class="chapter-pager" aria-label="Adjacent chapters">
          ${prevCh ? `<a class="pager-card prev" href="#/read/${prevCh.slug}"><small>← Previous</small><strong>${esc(prevCh.title)}</strong></a>` : `<div></div>`}
          ${nextCh ? `<a class="pager-card next" href="#/read/${nextCh.slug}"><small>Next →</small><strong>${esc(nextCh.title)}</strong></a>` : `<div></div>`}
        </nav>
      </div>
    `;

    // Wire chapter header controls
    document.getElementById("btnToggleDone").addEventListener("click", () => {
      if (state.completedChapters[slug]) delete state.completedChapters[slug];
      else state.completedChapters[slug] = Date.now();
      saveState();
      const nowDone = !!state.completedChapters[slug];
      const b = document.getElementById("btnToggleDone");
      b.classList.toggle("active", nowDone);
      b.innerHTML = nowDone ? "&#10003; Completed" : "Mark Chapter Complete";
      renderSidebarTree(document.getElementById("sidebarSearch").value);
      updateNavBadges();
      toast(nowDone ? "Chapter marked as completed!" : "Removed completed mark.");
    });

    document.getElementById("btnToggleChBm").addEventListener("click", () => {
      if (state.chapterBookmarks[slug]) delete state.chapterBookmarks[slug];
      else state.chapterBookmarks[slug] = true;
      saveState();
      const now = !!state.chapterBookmarks[slug];
      const b = document.getElementById("btnToggleChBm");
      b.classList.toggle("bookmarked", now);
      b.innerHTML = now ? "★ Saved" : "☆ Save Chapter";
      toast(now ? "Chapter saved to Bookmarks." : "Removed from Bookmarks.");
    });

    document.getElementById("btnToggleSelfTestQuick").addEventListener("click", () => {
      state.prefs.selfTest = !state.prefs.selfTest;
      saveState();
      applyPrefs();
      document.getElementById("btnToggleSelfTestQuick").textContent = state.prefs.selfTest ? "Show All Answers" : "Self-Test Mode";
      toast(state.prefs.selfTest ? "Self-Test ON — click any answer to reveal!" : "All answers revealed.");
    });

    document.getElementById("btnPrintCh").addEventListener("click", () => window.print());

    document.getElementById("sumIllustrationFig")?.addEventListener("click", () => {
      openLightbox(ch.illustration, `Visual Study Aid — ${ch.title}`);
    });

    document.getElementById("btnSpeakSummary")?.addEventListener("click", () => {
      const txt = document.getElementById("summaryProse")?.innerText || "";
      toggleSpeak("summary-" + slug, txt, document.getElementById("btnSpeakSummary"));
    });

    // Section tabs filtering/scrolling
    document.querySelectorAll("#sectionTabsBar .sec-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const target = tab.dataset.sec;
        activeSectionFilter = target;
        document.querySelectorAll("#sectionTabsBar .sec-tab").forEach((t) => t.classList.toggle("active", t === tab));
        const sumEl = document.getElementById("summary-card");
        if (target === "all") {
          if (sumEl) sumEl.hidden = false;
          document.querySelectorAll(".reader-section").forEach((s) => (s.hidden = false));
        } else if (target === "summary-card") {
          if (sumEl) sumEl.hidden = false;
          document.querySelectorAll(".reader-section").forEach((s) => (s.hidden = true));
          sumEl?.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          if (sumEl) sumEl.hidden = true;
          document.querySelectorAll(".reader-section").forEach((s) => (s.hidden = s.id !== target));
          window.scrollTo({ top: Math.min(window.scrollY, 260), behavior: "smooth" });
        }
      });
    });

    // Delegate Q&A card buttons
    document.getElementById("sectionsContainer").addEventListener("click", (e) => {
      const vocabSpan = e.target.closest(".vocab");
      if (vocabSpan && state.prefs.vocab === "hover") {
        vocabSpan.classList.toggle("revealed");
        return;
      }
      const btn = e.target.closest("[data-act]");
      const card = e.target.closest(".qa-card");
      if (!card) return;
      const itemId = card.dataset.itemId;
      if (e.target.closest(".qa-answer-body") && card.classList.contains("masked") && !btn) {
        card.classList.remove("masked");
        return;
      }
      if (!btn) return;
      const act = btn.dataset.act;
      const found = findItemInChapter(ch, itemId);
      if (!found) return;

      if (act === "rate") {
        const cur = Number(card.dataset.rating || 3);
        const next = cur >= 5 ? 2 : cur + 1;
        state.customRatings = state.customRatings || {};
        state.customRatings[itemId] = next;
        saveState();
        card.dataset.rating = String(next);
        btn.className = `rate-badge r${next}`;
        btn.innerHTML = `<span class="rate-stars">${starsStr(next)}</span><span>${rateLabel(next)}</span>`;
        toast(`Rating updated: ${next}/5 ★ (${rateLabel(next)})`);
        applyRatingFilterSort();
      } else if (act === "reveal") {
        card.classList.remove("masked");
      } else if (act === "ok") {
        if (state.understood[itemId]) delete state.understood[itemId];
        else state.understood[itemId] = true;
        saveState();
        card.classList.toggle("understood", !!state.understood[itemId]);
        btn.classList.toggle("active-ok", !!state.understood[itemId]);
      } else if (act === "bm") {
        if (state.bookmarks[itemId]) {
          delete state.bookmarks[itemId];
          toast("Bookmark removed.");
        } else {
          state.bookmarks[itemId] = {
            slug: ch.slug,
            title: ch.title,
            sec: found.secTitle,
            num: found.item.num || "",
            q: found.item.q,
            aPreview: found.item.aText.slice(0, 180),
            ts: Date.now(),
          };
          toast("Question bookmarked ★");
        }
        saveState();
        const isNow = !!state.bookmarks[itemId];
        card.classList.toggle("is-bookmarked", isNow);
        btn.classList.toggle("active-bm", isNow);
        btn.textContent = isNow ? "★" : "☆";
        updateNavBadges();
      } else if (act === "note") {
        openNoteModal(itemId, ch.slug, ch.title, found.item.q);
      } else if (act === "copy") {
        const plain = `${found.item.num ? found.item.num + ". " : ""}${found.item.q}\n\n${card.querySelector(".qa-answer-body").innerText}`;
        navigator.clipboard?.writeText(plain).then(() => toast("Answer copied to clipboard!")).catch(() => toast("Select text to copy."));
      } else if (act === "speak") {
        const plain = `${found.item.q}. ${card.querySelector(".qa-answer-body").innerText}`;
        toggleSpeak(itemId, plain, btn);
      }
    });

    // Apply importance rating filter & sort inside every section
    function applyRatingFilterSort() {
      document.querySelectorAll(".reader-section").forEach((sec) => {
        const cards = [...sec.querySelectorAll(".qa-card")];
        const sorted = [...cards].sort((a, b) => {
          const ra = Number(a.dataset.rating || 3), rb = Number(b.dataset.rating || 3);
          const ia = Number(a.dataset.origIdx || 0), ib = Number(b.dataset.origIdx || 0);
          if (readerSortMode === "rating-desc") return rb - ra || ia - ib;
          if (readerSortMode === "rating-asc") return ra - rb || ia - ib;
          return ia - ib;
        });
        let shown = 0;
        sorted.forEach((c) => {
          const r = Number(c.dataset.rating || 3);
          c.hidden = r < readerMinRating;
          if (!c.hidden) shown++;
          sec.appendChild(c);
        });
        const cnt = sec.querySelector(".sec-count");
        if (cnt) cnt.textContent = readerMinRating > 0 ? `${shown}/${cards.length} shown` : `${cards.length} item${cards.length === 1 ? "" : "s"}`;
      });
    }

    document.querySelectorAll("#ratingBar [data-rmin]").forEach((b) => {
      b.addEventListener("click", () => {
        readerMinRating = Number(b.dataset.rmin);
        document.querySelectorAll("#ratingBar [data-rmin]").forEach((x) => x.classList.toggle("active", x === b));
        applyRatingFilterSort();
      });
    });
    document.getElementById("readerSortSel").addEventListener("change", (e) => {
      readerSortMode = e.target.value;
      applyRatingFilterSort();
    });

    // Apply saved text highlights for this chapter
    applySavedHighlights(slug);

    // Populate right drawer
    renderDrawerForChapter(ch);

    // Jump to target item or top
    if (hashItem) {
      setTimeout(() => {
        const target = hashItem === "summary-card"
          ? document.getElementById("summary-card")
          : document.getElementById("item-" + hashItem);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
          target.classList.add("flash-target");
          setTimeout(() => target.classList.remove("flash-target"), 2000);
        }
      }, 60);
    } else {
      window.scrollTo({ top: 0 });
    }
  }

  function findItemInChapter(ch, itemId) {
    for (const s of ch.sections) {
      for (const it of s.items) {
        if (it.id === itemId) return { secTitle: s.title, item: it };
      }
    }
    return null;
  }

  // ---------- Right Drawer ----------
  function renderDrawerDefault() {
    document.getElementById("drawerVocabBadge").textContent = "";
    document.getElementById("drawerBody").innerHTML = `
      <p class="drawer-empty">Open any chapter to jump across its sections and browse all its vocabulary pairs right here.</p>
      <div style="padding:0 6px;font-size:12px;color:var(--ink-3);line-height:1.6">
        <strong style="color:var(--ink);display:block;margin-bottom:6px">Keyboard Shortcuts</strong>
        <div><kbd>/</kbd> or <kbd>Ctrl+K</kbd> — Global search</div>
        <div><kbd>T</kbd> — Cycle reading theme</div>
        <div><kbd>F</kbd> — Toggle Focus / Zen mode</div>
        <div><kbd>[</kbd> / <kbd>]</kbd> — Previous / Next chapter</div>
        <div><kbd>Esc</kbd> — Close popovers &amp; modals</div>
      </div>
    `;
  }

  function renderDrawerForChapter(ch) {
    document.getElementById("drawerVocabBadge").textContent = ch.vocabCount ? `(${ch.vocabCount})` : "";
    const body = document.getElementById("drawerBody");

    if (activeDrawerTab === "toc") {
      body.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:3px">
          ${ch.summaryHtml ? `<button type="button" class="toc-item" data-jump="summary-card"><span>Exam-Ready Summary</span><small>সারসংক্ষেপ</small></button>` : ""}
          ${ch.sections.map((s) => `<button type="button" class="toc-item" data-jump="${esc(s.id)}"><span>${esc(s.title)}</span><small>${s.count}</small></button>`).join("")}
        </div>
      `;
      body.querySelectorAll("[data-jump]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.dataset.jump;
          // Ensure visible if filtered
          const tab = document.querySelector(`#sectionTabsBar .sec-tab[data-sec="all"]`);
          if (activeSectionFilter !== "all" && tab) tab.click();
          setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 30);
          closeMobileSidebars();
        });
      });
    } else if (activeDrawerTab === "vocab") {
      const renderList = (q = "") => {
        const needle = q.trim().toLowerCase();
        const items = needle
          ? ch.vocab.filter((v) => v.w.toLowerCase().includes(needle) || v.e.toLowerCase().includes(needle) || v.b.includes(needle))
          : ch.vocab;
        return items.slice(0, 120).map((v) => `
          <div class="dvocab-item">
            <strong>${esc(v.w)}</strong>
            <div class="dv-en">${esc(v.e)}</div>
            <div class="dv-bn">${esc(v.b)}</div>
          </div>
        `).join("") || '<p class="drawer-empty">No matching words.</p>';
      };
      body.innerHTML = `
        <input class="dvocab-search" id="dvocabSearch" type="search" placeholder="Filter ${ch.vocab.length} words…" />
        <div id="dvocabList">${renderList()}</div>
      `;
      document.getElementById("dvocabSearch").addEventListener("input", (e) => {
        document.getElementById("dvocabList").innerHTML = renderList(e.target.value);
      });
    } else {
      const hlCount = (state.highlights[ch.slug] || []).length;
      body.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px">
          <div class="dvocab-item">
            <strong>Quick Reading Tools</strong>
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:8px">
              <button type="button" class="btn-secondary" id="dToolBlur">Toggle Blur Vocab Quiz</button>
              <button type="button" class="btn-secondary" id="dToolSelfTest">Toggle Self-Test Answers</button>
              <button type="button" class="btn-secondary" id="dToolZen">Enter Focus / Zen Mode</button>
              <button type="button" class="btn-secondary" id="dToolClearHl">Clear Highlights (${hlCount})</button>
            </div>
          </div>
          <div class="dvocab-item">
            <strong>Highlighting Tip</strong>
            <p style="margin:4px 0 0;color:var(--ink-2)">Select any sentence inside an answer to highlight it in Yellow, Green, or Pink — or hear it spoken aloud!</p>
          </div>
        </div>
      `;
      document.getElementById("dToolBlur").addEventListener("click", () => {
        state.prefs.vocab = state.prefs.vocab === "hover" ? "inline" : "hover";
        saveState(); applyPrefs();
        toast(state.prefs.vocab === "hover" ? "Blur Quiz ON — hover words to peek!" : "All vocab glosses visible.");
      });
      document.getElementById("dToolSelfTest").addEventListener("click", () => {
        state.prefs.selfTest = !state.prefs.selfTest;
        saveState(); applyPrefs();
        toast(state.prefs.selfTest ? "Self-Test ON" : "Self-Test OFF");
      });
      document.getElementById("dToolZen").addEventListener("click", toggleZenMode);
      document.getElementById("dToolClearHl").addEventListener("click", () => {
        delete state.highlights[ch.slug];
        saveState();
        document.querySelectorAll("mark[class^='user-hl-']").forEach((m) => m.replaceWith(document.createTextNode(m.textContent)));
        toast("Highlights cleared for this chapter.");
        renderDrawerForChapter(ch);
      });
    }
  }

  // ---------- Text Selection Highlighter ----------
  let pendingSelection = null;
  document.addEventListener("mouseup", () => {
    setTimeout(() => {
      const sel = window.getSelection();
      const bar = document.getElementById("selectionBar");
      if (!sel || sel.isCollapsed || !currentChapter) { bar.hidden = true; return; }
      const txt = sel.toString().trim();
      if (txt.length < 2 || txt.length > 350) { bar.hidden = true; return; }
      const anchorEl = sel.anchorNode?.parentElement?.closest(".qa-answer-body, .summary-prose");
      if (!anchorEl) { bar.hidden = true; return; }
      const card = anchorEl.closest(".qa-card");
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      pendingSelection = {
        text: txt,
        itemId: card ? card.dataset.itemId : "summary-prose",
        range: sel.getRangeAt(0).cloneRange(),
      };
      bar.hidden = false;
      bar.style.top = `${Math.max(8, rect.top - 48)}px`;
      bar.style.left = `${Math.min(window.innerWidth - 220, Math.max(8, rect.left + rect.width / 2 - 100))}px`;
    }, 10);
  });

  document.getElementById("selectionBar").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-hl]");
    if (!btn || !pendingSelection) return;
    const act = btn.dataset.hl;
    document.getElementById("selectionBar").hidden = true;
    if (act === "copy") {
      navigator.clipboard?.writeText(pendingSelection.text).then(() => toast("Selection copied!"));
      return;
    }
    if (act === "speak") {
      toggleSpeak("sel", pendingSelection.text, null);
      return;
    }
    // Apply visual highlight + persist
    if (wrapRangeHighlight(pendingSelection.range, act)) {
      const slug = currentChapter.slug;
      state.highlights[slug] = state.highlights[slug] || [];
      state.highlights[slug].push({ itemId: pendingSelection.itemId, text: pendingSelection.text, color: act });
      saveState();
      toast("Highlighted!");
    } else {
      toast("Tip: highlight text within a single paragraph.");
    }
    window.getSelection()?.removeAllRanges();
    pendingSelection = null;
  });

  function wrapRangeHighlight(range, color) {
    try {
      const mark = document.createElement("mark");
      mark.className = `user-hl-${color}`;
      range.surroundContents(mark);
      return true;
    } catch {
      return false;
    }
  }

  function applySavedHighlights(slug) {
    const list = state.highlights[slug];
    if (!list || !list.length) return;
    for (const h of list) {
      const container = h.itemId === "summary-prose"
        ? document.getElementById("summaryProse")
        : document.querySelector(`#item-${CSS.escape(h.itemId)} .qa-answer-body`);
      if (!container) continue;
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const idx = node.nodeValue.indexOf(h.text);
        if (idx !== -1 && !node.parentElement.closest("mark")) {
          const r = document.createRange();
          r.setStart(node, idx);
          r.setEnd(node, idx + h.text.length);
          wrapRangeHighlight(r, h.color);
          break;
        }
      }
    }
  }

  // ---------- 3. UPGRADED VOCABULARY STUDIO (SRS Learn, Study List, Flashcards, Quiz & Progress) ----------
  const SRS_DAYS = { 1: 1, 2: 3, 3: 7, 4: 21 };

  function ensureVocabState() {
    state.vocabStarred = state.vocabStarred || {};
    state.vocabSrs = state.vocabSrs || {};
    state.vocabDailyLog = state.vocabDailyLog || {};
    state.vocabGoal = Number(state.vocabGoal) || 20;
    state.vocabStreak = state.vocabStreak || { count: 0, best: 0, lastDate: "" };
  }

  function logVocabActivity(delta = 1) {
    ensureVocabState();
    const t = todayStr();
    state.vocabDailyLog[t] = (state.vocabDailyLog[t] || 0) + delta;
    if (state.vocabStreak.lastDate !== t) {
      const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      state.vocabStreak.count = state.vocabStreak.lastDate === yest ? state.vocabStreak.count + 1 : 1;
      state.vocabStreak.best = Math.max(state.vocabStreak.best || 0, state.vocabStreak.count);
      state.vocabStreak.lastDate = t;
    }
  }

  function gradeSrsWord(word, grade) {
    ensureVocabState();
    const k = word.toLowerCase();
    const prev = state.vocabSrs[k] || { box: 0, due: 0, reps: 0, lapses: 0 };
    let box = prev.box || 0;
    let lapses = prev.lapses || 0;
    const now = Date.now();
    if (grade === "again") {
      box = 1; lapses++;
      delete state.vocabMastered[k];
    } else if (grade === "hard") {
      box = Math.max(1, box);
      if (box >= 4) state.vocabMastered[k] = true;
    } else if (grade === "good") {
      box = Math.min(4, box + 1);
      if (box >= 4) state.vocabMastered[k] = true;
    } else if (grade === "easy") {
      box = Math.min(4, Math.max(box + 2, 3));
      if (box >= 4) state.vocabMastered[k] = true;
    }
    const dueDays = grade === "again" ? 0 : (SRS_DAYS[box] || 1);
    state.vocabSrs[k] = {
      box,
      due: grade === "again" ? now + 10 * 60 * 1000 : now + dueDays * 86400000,
      reps: (prev.reps || 0) + 1,
      lapses,
      last: now,
    };
    logVocabActivity(1);
    saveState();
  }

  function getVocabStats() {
    ensureVocabState();
    const now = Date.now();
    let box1 = 0, box23 = 0, box4 = 0, due = 0;
    for (const v of (vocabBank || [])) {
      const k = v.w.toLowerCase();
      const s = state.vocabSrs[k];
      if (state.vocabMastered[k] || (s && s.box >= 4)) box4++;
      else if (s && s.box >= 2) { box23++; if (s.due <= now) due++; }
      else if (s && s.box === 1) { box1++; if (s.due <= now) due++; }
    }
    const total = (vocabBank || []).length;
    const newCount = Math.max(0, total - box1 - box23 - box4);
    const todayCount = state.vocabDailyLog[todayStr()] || 0;
    return { total, newCount, box1, box23, box4, due, todayCount };
  }

  function buildSrsQueue(roundSize = 15) {
    ensureVocabState();
    const now = Date.now();
    const dueWords = [];
    const newWords = [];
    for (const v of vocabDeck) {
      const k = v.w.toLowerCase();
      const s = state.vocabSrs[k];
      if (state.vocabMastered[k] || (s && s.box >= 4)) continue;
      if (s && s.box > 0 && s.due <= now) dueWords.push(v);
      else if (!s || s.box === 0) newWords.push(v);
    }
    // Starred words first among new words
    newWords.sort((a, b) => (state.vocabStarred[b.w.toLowerCase()] ? 1 : 0) - (state.vocabStarred[a.w.toLowerCase()] ? 1 : 0));
    srsQueue = dueWords.concat(newWords).slice(0, roundSize);
    srsHistory = [];
    srsReveal = true;
    srsSessionStats = { done: 0, good: 0, again: 0, total: srsQueue.length, finished: srsQueue.length === 0 };
  }

  function renderBnSynPills(v, centered = false) {
    const arr = (v.bs && v.bs.length) ? v.bs : String(v.b || "").split(/\s*\/\s*|\s+বা\s+/).filter(Boolean);
    return `<div class="vword-bn-group" ${centered ? 'style="justify-content:center;margin:8px 0"' : ""}>${arr.map((syn) => `<span class="vword-bn-pill">${esc(syn)}</span>`).join("")}</div>`;
  }

  function vocabMemoryTip(v) {
    const w = v.w.toLowerCase();
    const len = w.length;
    const prefix = w.startsWith("un") || w.startsWith("in") || w.startsWith("im") || w.startsWith("dis")
      ? `Negative prefix "${w.slice(0, w.startsWith("dis") ? 3 : 2)}-"`
      : w.endsWith("tion") || w.endsWith("sion") ? `Noun suffix "-tion/-sion"`
      : w.endsWith("ous") || w.endsWith("ive") || w.endsWith("ful") ? `Adjective ending`
      : w.endsWith("ly") ? `Adverb ending "-ly"`
      : `First letters "${v.w.slice(0, Math.min(3, len)).toUpperCase()}"`;
    return `${prefix} · Link <strong>${esc(v.w)}</strong> = <em>${esc(v.e)}</em> (${esc(v.b)}) in <strong>${esc(v.ct)}</strong>.`;
  }

  async function renderVocabStudio() {
    const main = document.getElementById("mainContent");
    main.innerHTML = `<div class="loading-state"><div class="spinner"></div><p>Loading ${MANIFEST.stats.vocabUnique.toLocaleString()} memorable vocabulary words…</p></div>`;
    await loadVocabBank();
    rebuildVocabDeck();
    drawVocabStudio();
  }

  function rebuildVocabDeck() {
    ensureVocabState();
    let pool = vocabBank || [];
    if (vocabSubject === "unmastered") pool = pool.filter((v) => !state.vocabMastered[v.w.toLowerCase()]);
    else if (vocabSubject === "mastered") pool = pool.filter((v) => !!state.vocabMastered[v.w.toLowerCase()]);
    else if (vocabSubject === "starred") pool = pool.filter((v) => !!state.vocabStarred[v.w.toLowerCase()]);
    else if (vocabSubject === "due") {
      const now = Date.now();
      pool = pool.filter((v) => {
        const s = state.vocabSrs[v.w.toLowerCase()];
        return s && s.box > 0 && s.box < 4 && s.due <= now;
      });
    } else if (vocabSubject !== "all") pool = pool.filter((v) => v.s === vocabSubject);

    const q = vocabSearchQuery.trim().toLowerCase();
    if (q) {
      pool = pool.filter((v) =>
        v.w.toLowerCase().includes(q) ||
        v.e.toLowerCase().includes(q) ||
        v.b.includes(q) ||
        v.ct.toLowerCase().includes(q)
      );
    }
    vocabDeck = [...pool];
    vocabIdx = 0;
    vocabFlipped = false;
    vocabListLimit = 60;
    buildSrsQueue(15);
    if (vocabDeck.length >= 4) nextQuizQuestion(false);
    else quizState.current = null;
  }

  function shuffleDeck() {
    for (let i = vocabDeck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [vocabDeck[i], vocabDeck[j]] = [vocabDeck[j], vocabDeck[i]];
    }
    vocabIdx = 0;
    vocabFlipped = false;
  }

  function nextQuizQuestion(redraw = true) {
    if (vocabDeck.length < 4) return;
    const target = vocabDeck[Math.floor(Math.random() * vocabDeck.length)];
    const opts = [target];
    while (opts.length < 4) {
      const cand = vocabDeck[Math.floor(Math.random() * vocabDeck.length)];
      if (!opts.some((o) => o.b === cand.b)) opts.push(cand);
    }
    opts.sort(() => Math.random() - 0.5);
    quizState.current = target;
    quizState.options = opts;
    quizState.answered = false;
    quizState.lastCorrect = null;
    if (redraw) drawVocabStudio();
  }

  function renderVocabProgressTab(st) {
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000);
      const key = d.toISOString().slice(0, 10);
      const lbl = d.toLocaleDateString("en", { weekday: "short" });
      days.push({ key, lbl, val: state.vocabDailyLog[key] || 0 });
    }
    const maxVal = Math.max(state.vocabGoal, ...days.map((d) => d.val), 10);
    const total = Math.max(1, st.total);
    const subjRows = MANIFEST.subjects.map((s) => {
      const sw = vocabBank.filter((v) => v.s === s.key);
      let m = 0, l = 0;
      for (const v of sw) {
        const k = v.w.toLowerCase();
        if (state.vocabMastered[k] || (state.vocabSrs[k]?.box >= 4)) m++;
        else if (state.vocabSrs[k]?.box > 0) l++;
      }
      const p = Math.round((m / Math.max(1, sw.length)) * 100);
      return `
        <div class="subj-prog-row" style="display:flex;flex-direction:column;gap:8px">
          <div class="subj-prog-top" style="margin:0;flex-wrap:wrap;gap:6px">
            <span><strong>${esc(s.name)}</strong> <small style="color:var(--ink-3)">(${esc(s.code)} · ${esc(s.bn)})</small></span>
            <span style="display:flex;align-items:center;gap:10px">
              <small style="color:var(--ink-2)">${m} mastered · ${l} learning / ${sw.length} (${p}%)</small>
              <button type="button" class="mini-btn" data-study-subj="${esc(s.key)}" style="padding:4px 10px;border-radius:7px;border:1px solid var(--primary);background:var(--primary-soft);color:var(--primary);font-size:11.5px;font-weight:700">Learn →</button>
            </span>
          </div>
          <div class="mini-progress" style="height:8px;margin:0"><span style="width:${p}%;background:${s.color}"></span></div>
        </div>
      `;
    }).join("");

    return `
      <div class="spot-card" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <span class="spot-label">📊 Mastery Funnel · শেখার ধাপসমূহ</span>
          <span style="font-size:12px;color:var(--ink-3);font-weight:600">Daily Goal:
            ${[10, 20, 30, 50].map((g) => `<button type="button" class="chip-btn ${state.vocabGoal === g ? "active" : ""}" data-set-vgoal="${g}" style="padding:3px 9px;font-size:11.5px">${g}/day</button>`).join(" ")}
          </span>
        </div>
        <div class="funnel-bar">
          <span class="funnel-seg-m" style="width:${(st.box4 / total) * 100}%"></span>
          <span class="funnel-seg-r" style="width:${(st.box23 / total) * 100}%"></span>
          <span class="funnel-seg-l" style="width:${(st.box1 / total) * 100}%"></span>
          <span class="funnel-seg-n" style="width:${(st.newCount / total) * 100}%"></span>
        </div>
        <div class="funnel-legend">
          <span><i class="funnel-dot" style="background:#16A34A"></i> Mastered (Box 4): ${st.box4}</span>
          <span><i class="funnel-dot" style="background:var(--accent)"></i> Reviewing (Box 2–3): ${st.box23}</span>
          <span><i class="funnel-dot" style="background:#F59E0B"></i> Learning (Box 1): ${st.box1}</span>
          <span><i class="funnel-dot" style="background:var(--border-strong)"></i> New: ${st.newCount}</span>
        </div>
      </div>

      <div class="spot-card" style="margin-bottom:16px">
        <span class="spot-label">📅 Last 7 Days Activity · গত ৭ দিনের চর্চা (Goal: ${state.vocabGoal}/day)</span>
        <div class="week-chart">
          ${days.map((d) => {
            const h = Math.round((d.val / maxVal) * 100);
            const met = d.val >= state.vocabGoal;
            return `<div class="week-col">
              <span class="week-val">${d.val}</span>
              <div class="week-bar-wrap"><div class="week-bar-fill ${met ? "goal-met" : ""}" style="height:${d.val ? Math.max(8, h) : 0}%"></div></div>
              <span class="week-day">${d.lbl}</span>
            </div>`;
          }).join("")}
        </div>
      </div>

      <h2 style="font-family:var(--font-serif);margin:18px 0 10px">Vocabulary Progress by Subject</h2>
      ${subjRows}

      <div class="saved-item" style="margin-top:20px;flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap">
        <div>
          <strong>Reset Vocabulary Progress</strong>
          <p>Clears spaced-repetition boxes, daily logs, mastered, and starred words (keeps chapter notes).</p>
        </div>
        <button type="button" class="text-btn danger" id="btnResetVocabProg">Reset Vocab Data</button>
      </div>
    `;
  }

  function drawVocabStudio() {
    ensureVocabState();
    const main = document.getElementById("mainContent");
    const st = getVocabStats();
    const starredCount = Object.keys(state.vocabStarred).length;
    const goalPct = Math.min(100, Math.round((st.todayCount / state.vocabGoal) * 100));
    const masteredPct = Math.round((st.box4 / Math.max(1, st.total)) * 100);
    const card = vocabDeck[vocabIdx];
    const shownList = vocabDeck.slice(0, vocabListLimit);
    const curSrs = srsQueue[0];
    const curSrsMeta = curSrs ? (state.vocabSrs[curSrs.w.toLowerCase()] || { box: 0 }) : { box: 0 };
    const stageCls = curSrsMeta.box >= 4 ? "srs-stage-mastered" : curSrsMeta.box >= 2 ? "srs-stage-review" : curSrsMeta.box === 1 ? "srs-stage-learning" : "srs-stage-new";
    const stageLbl = curSrsMeta.box >= 4 ? "Mastered" : curSrsMeta.box >= 2 ? `Reviewing · Box ${curSrsMeta.box}` : curSrsMeta.box === 1 ? "Learning · Box 1" : "New Word";

    main.innerHTML = `
      <div class="studio-wrap" style="max-width:1080px">
        <div class="page-head">
          <div>
            <h1>Vocabulary Studio · শব্দার্থ ভাণ্ডার</h1>
            <p>স্পেসড-রিপিটিশন লার্নিং, বাংলা অর্থ ও প্রোগ্রেস ট্র্যাকারসহ <strong>${st.total.toLocaleString()}টি</strong> গুরুত্বপূর্ণ শব্দ।</p>
          </div>
          <div class="pill-group">
            <button type="button" class="chip-btn ${vocabMode === "learn" ? "active" : ""}" id="vmLearn">🎯 Learn (${srsQueue.length})</button>
            <button type="button" class="chip-btn ${vocabMode === "list" ? "active" : ""}" id="vmList">Study List</button>
            <button type="button" class="chip-btn ${vocabMode === "cards" ? "active" : ""}" id="vmCards">3D Flashcards</button>
            <button type="button" class="chip-btn ${vocabMode === "quiz" ? "active" : ""}" id="vmQuiz">MCQ Quiz</button>
            <button type="button" class="chip-btn ${vocabMode === "progress" ? "active" : ""}" id="vmProg">📊 Progress</button>
          </div>
        </div>

        <section class="srs-goal-card">
          <div class="srs-goal-left">
            <strong>${st.todayCount >= state.vocabGoal ? "🎉 Daily Goal Complete!" : `Today's Learning Goal: ${st.todayCount} / ${state.vocabGoal} words`}</strong>
            <span>🔥 ${state.vocabStreak.count}-day streak (Best: ${state.vocabStreak.best || 0}) · <strong>${st.due}</strong> due for review · <strong>${st.box4}</strong> mastered (${masteredPct}%)</span>
            <div class="srs-goal-bar"><span style="width:${goalPct}%"></span></div>
          </div>
          <div class="srs-goal-right">
            <button type="button" class="hero-btn-primary" id="btnStartRound">${st.due > 0 ? `Review ${st.due} Due →` : "Start Learning Round →"}</button>
          </div>
        </section>

        ${vocabMode !== "progress" ? `
          <div class="vocab-controls">
            <input class="vocab-search-in" id="vocabSearchIn" type="search" value="${esc(vocabSearchQuery)}" placeholder="Search English word, বাংলা অর্থ, or chapter…" aria-label="Search vocabulary" />
            <select id="vocabSubjSel" aria-label="Filter vocabulary by subject">
              <option value="all" ${vocabSubject === "all" ? "selected" : ""}>All Subjects (${st.total})</option>
              <option value="due" ${vocabSubject === "due" ? "selected" : ""}>Due for Review (${st.due})</option>
              <option value="unmastered" ${vocabSubject === "unmastered" ? "selected" : ""}>Still Learning Only</option>
              <option value="starred" ${vocabSubject === "starred" ? "selected" : ""}>★ Starred Words (${starredCount})</option>
              <option value="mastered" ${vocabSubject === "mastered" ? "selected" : ""}>✓ Mastered Only (${st.box4})</option>
              ${MANIFEST.subjects.map((s) => `<option value="${s.key}" ${vocabSubject === s.key ? "selected" : ""}>${esc(s.name)} (${s.code})</option>`).join("")}
            </select>
            <button type="button" class="btn-secondary" id="btnShuffleDeck">Shuffle ↻</button>
            ${vocabMode === "quiz" ? `<span class="badge-paper">Score: ${quizState.score}/${quizState.total} · ${quizState.streak}🔥</span>` : ""}
          </div>
        ` : ""}

        ${vocabMode === "progress" ? renderVocabProgressTab(st) : vocabMode === "learn" ? (
          curSrs && !srsSessionStats.finished ? `
            <div class="srs-learn-card">
              <div class="srs-session-meta">
                <span class="srs-stage-pill ${stageCls}">${stageLbl}</span>
                <span style="display:flex;align-items:center;gap:10px">
                  <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;cursor:pointer;color:var(--ink-2)">
                    <input type="checkbox" id="chkSrsHide" ${!srsReveal ? "checked" : ""} /> Quiz mode
                  </label>
                  <span>${srsSessionStats.done} done · ${srsQueue.length} left</span>
                </span>
              </div>
              <div class="mini-progress" style="height:6px;margin-bottom:22px"><span style="width:${Math.round((srsSessionStats.done / Math.max(1, srsSessionStats.done + srsQueue.length)) * 100)}%"></span></div>
              <div class="fc-kicker">${esc(curSrs.ct)}</div>
              <div class="fc-word" style="font-size:clamp(34px,5vw,48px);margin:6px 0 12px">${esc(curSrs.w)}</div>
              <button type="button" class="btn-secondary" id="srsSpeak">🔊 Pronounce</button>

              ${!srsReveal ? `
                <div style="margin-top:22px">
                  <button type="button" class="btn-primary" id="btnSrsReveal" style="padding:11px 24px;font-size:14.5px">Show Answer · অর্থ দেখুন</button>
                </div>
              ` : `
                <div class="srs-answer-box">
                  <div class="fc-en">${esc(curSrs.e)}</div>
                  ${renderBnSynPills(curSrs, true)}
                  <div class="vword-tip" style="max-width:520px;margin:12px auto 0">${vocabMemoryTip(curSrs)}</div>
                </div>
              `}

              <div class="srs-grade-row">
                <button type="button" class="srs-grade-btn sg-again" data-grade="again">Again<small>আবার দেখব</small></button>
                <button type="button" class="srs-grade-btn sg-hard" data-grade="hard">Hard<small>কঠিন (1d)</small></button>
                <button type="button" class="srs-grade-btn sg-good" data-grade="good">Good<small>মনে ছিল (${SRS_DAYS[Math.min(4, (curSrsMeta.box || 0) + 1)]}d)</small></button>
                <button type="button" class="srs-grade-btn sg-easy" data-grade="easy">Easy<small>খুব সহজ (${SRS_DAYS[Math.min(4, Math.max((curSrsMeta.box || 0) + 2, 3))]}d)</small></button>
              </div>

              <div class="fc-actions" style="margin-top:16px;justify-content:space-between">
                <button type="button" class="btn-secondary" id="btnSrsPrev" ${srsHistory.length ? "" : "disabled"}>← Previous</button>
                <a class="btn-secondary" href="#/read/${esc(curSrs.c)}">Open Chapter</a>
                <button type="button" class="btn-primary" id="btnSrsNext">Next Word →</button>
              </div>
            </div>
          ` : `
            <div class="srs-learn-card">
              <div style="font-size:44px;margin-bottom:8px">🎉</div>
              <h2 style="font-family:var(--font-serif);margin:0 0 8px">Learning Round Complete!</h2>
              <p style="color:var(--ink-2);margin:0 0 18px">Reviewed <strong>${srsSessionStats.done}</strong> words · Good/Easy: <strong>${srsSessionStats.good}</strong> · Again: <strong>${srsSessionStats.again}</strong> · Today's total: <strong>${st.todayCount}/${state.vocabGoal}</strong></p>
              <div class="fc-actions">
                <button type="button" class="btn-primary" id="btnNextRound">Start Next 15 Words →</button>
                <button type="button" class="btn-secondary" id="btnViewProgAfter">View Full Progress</button>
              </div>
            </div>
          `
        ) : !vocabDeck.length ? '<div class="loading-state"><p>No words match this filter — try clearing the search or choosing All Subjects.</p></div>' : vocabMode === "list" ? `
          <div class="vocab-list-grid" id="vocabListGrid">
            ${shownList.map((v) => {
              const k = v.w.toLowerCase();
              const isM = !!state.vocabMastered[k];
              const isS = !!state.vocabStarred[k];
              const box = state.vocabSrs[k]?.box || 0;
              return `
                <article class="vword-card ${isM ? "is-mastered" : ""} ${isS ? "is-fav" : ""}" data-vk="${esc(k)}" data-vw="${esc(v.w)}">
                  <div class="vword-top">
                    <h3 class="vword-title">${esc(v.w)}</h3>
                    <div class="vword-actions">
                      <button type="button" class="qa-tool-btn" data-vact="speak" title="Pronounce">🔊</button>
                      <button type="button" class="qa-tool-btn ${isS ? "active-bm" : ""}" data-vact="star" title="Star favorite">${isS ? "★" : "☆"}</button>
                      <button type="button" class="qa-tool-btn ${isM ? "active-ok" : ""}" data-vact="master" title="Mark mastered">&#10003;</button>
                    </div>
                  </div>
                  <div class="vword-en">Simple English: <strong>${esc(v.e)}</strong></div>
                  ${renderBnSynPills(v, false)}
                  <div class="vword-tip">${vocabMemoryTip(v)}</div>
                  <div class="vword-foot">
                    <a href="#/read/${esc(v.c)}">${esc(v.ct)} →</a>
                    <span>${v.freq > 1 ? `×${v.freq} ch. · ` : ""}${isM ? "✓ Mastered" : box > 0 ? `Box ${box}` : "New"}</span>
                  </div>
                </article>
              `;
            }).join("")}
          </div>
          ${vocabDeck.length > vocabListLimit ? `
            <div class="load-more-wrap">
              <button type="button" class="btn-primary" id="btnLoadMoreVocab">Show More Words (${vocabDeck.length - vocabListLimit} remaining)</button>
            </div>
          ` : ""}
        ` : vocabMode === "cards" ? `
          <div style="text-align:center;font-size:12.5px;color:var(--ink-3);margin-bottom:4px">
            Card <strong>${vocabIdx + 1}</strong> / ${vocabDeck.length} · Click card to flip &amp; hear pronunciation
          </div>
          <div class="flashcard-stage">
            <div class="flashcard-inner ${vocabFlipped ? "flipped" : ""}" id="fcInner">
              <div class="fc-face fc-front">
                <span class="fc-kicker">${esc(card.ct)} · Tap to reveal বাংলা &amp; memory tip</span>
                <div class="fc-word">${esc(card.w)}</div>
                <button type="button" class="btn-secondary" id="fcSpeak">🔊 Pronounce</button>
              </div>
              <div class="fc-face fc-back">
                <span class="fc-kicker">Simple English &amp; বাংলা প্রতিশব্দসমূহ</span>
                <div class="fc-en">${esc(card.e)}</div>
                ${renderBnSynPills(card, true)}
                <div class="vword-tip" style="max-width:460px;margin:6px auto 10px">${vocabMemoryTip(card)}</div>
                <div class="fc-src">From: <a href="#/read/${esc(card.c)}" style="color:var(--primary);text-decoration:underline">${esc(card.ct)}</a></div>
              </div>
            </div>
          </div>
          <div class="fc-actions">
            <button type="button" class="btn-secondary" id="fcPrev">← Previous</button>
            <button type="button" class="btn-secondary ${state.vocabStarred[card.w.toLowerCase()] ? "bookmarked" : ""}" id="fcStar">
              ${state.vocabStarred[card.w.toLowerCase()] ? "★ Starred" : "☆ Star"}
            </button>
            <button type="button" class="btn-secondary ${state.vocabMastered[card.w.toLowerCase()] ? "active" : ""}" id="fcMaster">
              ${state.vocabMastered[card.w.toLowerCase()] ? "&#10003; Mastered" : "Mark Mastered"}
            </button>
            <button type="button" class="btn-primary" id="fcNext">Next Word →</button>
          </div>
        ` : quizState.current ? `
          <div class="quiz-card">
            <span class="fc-kicker">Choose the correct Bengali meaning · ${esc(quizState.current.ct)}</span>
            <div class="fc-word" style="font-size:32px;margin-top:6px;display:flex;align-items:center;gap:10px;justify-content:center">
              <span>${esc(quizState.current.w)}</span>
              <button type="button" class="qa-tool-btn" id="quizSpeak" title="Pronounce">🔊</button>
            </div>
            <p style="margin:0;color:var(--ink-3);font-size:13px;text-align:center">Simple English hint: <strong>${esc(quizState.current.e)}</strong></p>
            <div class="quiz-options">
              ${quizState.options.map((opt, idx) => `<button type="button" class="quiz-opt" data-qopt="${idx}" style="font-family:var(--font-bn)">${esc(opt.b)}</button>`).join("")}
            </div>
            <div id="quizFeedback"></div>
            <div style="display:flex;justify-content:flex-end;margin-top:12px">
              <button type="button" class="btn-primary" id="btnNextQuiz">Next Question →</button>
            </div>
          </div>
        ` : '<div class="loading-state"><p>Select a filter with at least 4 words to play the MCQ quiz.</p></div>'}
      </div>
    `;

    document.getElementById("vmLearn").addEventListener("click", () => { vocabMode = "learn"; if (!srsQueue.length) buildSrsQueue(15); drawVocabStudio(); });
    document.getElementById("vmList").addEventListener("click", () => { vocabMode = "list"; drawVocabStudio(); });
    document.getElementById("vmCards").addEventListener("click", () => { vocabMode = "cards"; drawVocabStudio(); });
    document.getElementById("vmQuiz").addEventListener("click", () => { vocabMode = "quiz"; if (!quizState.current) nextQuizQuestion(false); drawVocabStudio(); });
    document.getElementById("vmProg").addEventListener("click", () => { vocabMode = "progress"; drawVocabStudio(); });
    document.getElementById("btnStartRound").addEventListener("click", () => { vocabMode = "learn"; buildSrsQueue(15); drawVocabStudio(); });

    document.getElementById("vocabSubjSel")?.addEventListener("change", (e) => { vocabSubject = e.target.value; rebuildVocabDeck(); drawVocabStudio(); });
    document.getElementById("btnShuffleDeck")?.addEventListener("click", () => { shuffleDeck(); buildSrsQueue(15); if (vocabMode === "quiz") nextQuizQuestion(false); drawVocabStudio(); toast("Deck shuffled!"); });

    let vDeb = null;
    document.getElementById("vocabSearchIn")?.addEventListener("input", (e) => {
      clearTimeout(vDeb);
      vocabSearchQuery = e.target.value;
      vDeb = setTimeout(() => {
        const pos = e.target.selectionStart;
        rebuildVocabDeck(); drawVocabStudio();
        const ni = document.getElementById("vocabSearchIn");
        if (ni) { ni.focus(); ni.setSelectionRange(pos, pos); }
      }, 180);
    });

    // SRS Learn Session bindings
    document.getElementById("srsSpeak")?.addEventListener("click", () => toggleSpeak("srs", curSrs.w, null));
    document.getElementById("btnSrsReveal")?.addEventListener("click", () => { srsReveal = true; drawVocabStudio(); });
    document.getElementById("chkSrsHide")?.addEventListener("change", (e) => { srsReveal = !e.target.checked; drawVocabStudio(); });
    document.getElementById("btnSrsPrev")?.addEventListener("click", () => {
      if (!srsHistory.length) return;
      const prev = srsHistory.pop();
      srsQueue.unshift(prev);
      drawVocabStudio();
    });
    document.getElementById("btnSrsNext")?.addEventListener("click", () => {
      const item = srsQueue.shift();
      if (!item) return;
      srsHistory.push(item);
      gradeSrsWord(item.w, "good"); // Counts as learned & updates Daily Goal, Streak & Progress!
      srsSessionStats.done++;
      srsSessionStats.good++;
      if (srsQueue.length === 0) srsSessionStats.finished = true;
      drawVocabStudio();
    });
    document.querySelectorAll("[data-grade]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const grade = btn.dataset.grade;
        const item = srsQueue.shift();
        if (!item) return;
        srsHistory.push(item);
        gradeSrsWord(item.w, grade);
        srsSessionStats.done++;
        if (grade === "again") {
          srsSessionStats.again++;
          srsQueue.push(item); // Re-queue inside this session!
        } else {
          srsSessionStats.good++;
        }
        if (srsQueue.length === 0) srsSessionStats.finished = true;
        drawVocabStudio();
      });
    });
    document.getElementById("btnNextRound")?.addEventListener("click", () => { buildSrsQueue(15); drawVocabStudio(); });
    document.getElementById("btnViewProgAfter")?.addEventListener("click", () => { vocabMode = "progress"; drawVocabStudio(); });

    // Progress tab bindings
    document.querySelectorAll("[data-set-vgoal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.vocabGoal = Number(btn.dataset.setVgoal);
        saveState(); drawVocabStudio();
        toast(`Daily goal set to ${state.vocabGoal} words/day!`);
      });
    });
    document.querySelectorAll("[data-study-subj]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vocabSubject = btn.dataset.studySubj;
        vocabMode = "learn";
        rebuildVocabDeck();
        drawVocabStudio();
      });
    });
    document.getElementById("btnResetVocabProg")?.addEventListener("click", () => {
      if (!confirm("Reset all vocabulary learning boxes, streak, mastered, and starred words?")) return;
      state.vocabSrs = {}; state.vocabMastered = {}; state.vocabStarred = {};
      state.vocabDailyLog = {}; state.vocabStreak = { count: 0, best: 0, lastDate: "" };
      saveState(); rebuildVocabDeck(); drawVocabStudio();
      toast("Vocabulary progress reset.");
    });

    document.getElementById("btnLoadMoreVocab")?.addEventListener("click", () => { vocabListLimit += 60; drawVocabStudio(); });

    document.getElementById("vocabListGrid")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-vact]");
      if (!btn) return;
      const cardEl = btn.closest(".vword-card");
      const k = cardEl.dataset.vk;
      const w = cardEl.dataset.vw;
      const act = btn.dataset.vact;
      if (act === "speak") toggleSpeak("v-" + k, w, btn);
      else if (act === "star") {
        if (state.vocabStarred[k]) delete state.vocabStarred[k];
        else state.vocabStarred[k] = true;
        saveState();
        cardEl.classList.toggle("is-fav", !!state.vocabStarred[k]);
        btn.classList.toggle("active-bm", !!state.vocabStarred[k]);
        btn.textContent = state.vocabStarred[k] ? "★" : "☆";
      } else if (act === "master") {
        if (state.vocabMastered[k]) {
          delete state.vocabMastered[k];
          if (state.vocabSrs[k]) state.vocabSrs[k].box = 1;
        } else {
          gradeSrsWord(w, "easy");
          state.vocabMastered[k] = true;
          state.vocabSrs[k].box = 4;
        }
        saveState();
        cardEl.classList.toggle("is-mastered", !!state.vocabMastered[k]);
        btn.classList.toggle("active-ok", !!state.vocabMastered[k]);
      }
    });

    document.getElementById("fcInner")?.addEventListener("click", (e) => {
      if (e.target.closest("#fcSpeak") || e.target.closest("a")) return;
      vocabFlipped = !vocabFlipped;
      e.currentTarget.classList.toggle("flipped", vocabFlipped);
    });
    document.getElementById("fcSpeak")?.addEventListener("click", (e) => { e.stopPropagation(); toggleSpeak("fc", card.w, null); });
    document.getElementById("quizSpeak")?.addEventListener("click", () => toggleSpeak("qz", quizState.current.w, null));
    document.getElementById("fcPrev")?.addEventListener("click", () => { vocabIdx = (vocabIdx - 1 + vocabDeck.length) % vocabDeck.length; vocabFlipped = false; drawVocabStudio(); });
    document.getElementById("fcNext")?.addEventListener("click", () => { vocabIdx = (vocabIdx + 1) % vocabDeck.length; vocabFlipped = false; drawVocabStudio(); });
    document.getElementById("fcStar")?.addEventListener("click", () => {
      const k = card.w.toLowerCase();
      if (state.vocabStarred[k]) delete state.vocabStarred[k]; else state.vocabStarred[k] = true;
      saveState(); drawVocabStudio();
    });
    document.getElementById("fcMaster")?.addEventListener("click", () => {
      const k = card.w.toLowerCase();
      if (state.vocabMastered[k]) { delete state.vocabMastered[k]; if (state.vocabSrs[k]) state.vocabSrs[k].box = 1; saveState(); }
      else { gradeSrsWord(card.w, "easy"); state.vocabMastered[k] = true; state.vocabSrs[k].box = 4; saveState(); }
      drawVocabStudio();
    });

    document.querySelectorAll(".quiz-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (quizState.answered) return;
        quizState.answered = true;
        quizState.total++;
        const chosen = quizState.options[Number(btn.dataset.qopt)];
        const isRight = chosen.b === quizState.current.b;
        const fb = document.getElementById("quizFeedback");
        if (isRight) {
          quizState.score++; quizState.streak++;
          quizState.bestStreak = Math.max(quizState.bestStreak, quizState.streak);
          btn.classList.add("correct");
          gradeSrsWord(quizState.current.w, "good");
          if (fb) fb.innerHTML = `<div class="quiz-feedback" style="background:var(--accent-soft);color:var(--accent-ink)"><strong>✓ Correct!</strong> ${vocabMemoryTip(quizState.current)}</div>`;
        } else {
          quizState.streak = 0;
          btn.classList.add("wrong");
          gradeSrsWord(quizState.current.w, "again");
          document.querySelectorAll(".quiz-opt").forEach((b, i) => {
            if (quizState.options[i].b === quizState.current.b) b.classList.add("correct");
          });
          if (fb) fb.innerHTML = `<div class="quiz-feedback"><strong>Not quite — queued for review:</strong> ${vocabMemoryTip(quizState.current)}</div>`;
        }
        document.querySelectorAll(".quiz-opt").forEach((b) => (b.disabled = true));
      });
    });
    document.getElementById("btnNextQuiz")?.addEventListener("click", () => nextQuizQuestion(true));
  }

  // ---------- 4. BOOKMARKS & NOTES VIEW ----------
  function renderSavedView() {
    const main = document.getElementById("mainContent");
    const bms = Object.entries(state.bookmarks).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    const notes = Object.entries(state.notes).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    const chBms = Object.keys(state.chapterBookmarks).map(getChapterMeta).filter(Boolean);

    main.innerHTML = `
      <div class="studio-wrap">
        <div class="page-head">
          <div>
            <h1>Bookmarks &amp; Personal Notes</h1>
            <p>সংরক্ষিত প্রশ্ন, অধ্যায় ও নিজের পরীক্ষার নোট</p>
          </div>
        </div>

        ${chBms.length ? `
          <h2 style="font-family:var(--font-serif);margin:14px 0 10px">Saved Chapters (${chBms.length})</h2>
          <div class="card-grid" style="margin-bottom:24px">
            ${chBms.map((c) => `
              <a class="chapter-card" href="#/read/${c.slug}">
                <div class="card-body">
                  <h3>${esc(c.title)}</h3>
                  <p class="card-preview">${esc(c.subjectName)} · ${c.questionCount} Q&amp;As</p>
                </div>
              </a>
            `).join("")}
          </div>
        ` : ""}

        <h2 style="font-family:var(--font-serif);margin:14px 0 10px">Bookmarked Questions (${bms.length})</h2>
        ${bms.length ? bms.map(([id, b]) => `
          <div class="saved-item">
            <div class="saved-item-head">
              <span>${esc(b.title)} · ${esc(b.sec)}</span>
              <button type="button" class="text-btn danger" data-del-bm="${esc(id)}">Remove</button>
            </div>
            <h3><a href="#/read/${esc(b.slug)}::${esc(id)}">${b.num ? esc(b.num) + ". " : ""}${esc(b.q)}</a></h3>
            <p>${esc(b.aPreview)}…</p>
          </div>
        `).join("") : '<div class="saved-item"><p>No bookmarked questions yet. Click the <strong>☆</strong> icon on any question while reading!</p></div>'}

        <h2 style="font-family:var(--font-serif);margin:24px 0 10px">Personal Notes (${notes.length})</h2>
        ${notes.length ? notes.map(([id, n]) => `
          <div class="saved-item">
            <div class="saved-item-head">
              <span>${esc(n.title)}</span>
              <button type="button" class="text-btn danger" data-del-note="${esc(id)}">Delete</button>
            </div>
            <h3><a href="#/read/${esc(n.slug)}::${esc(id)}">${esc(n.q)}</a></h3>
            <div class="qa-note-box" style="margin-top:4px"><strong>Note:</strong><span>${esc(n.text)}</span></div>
          </div>
        `).join("") : '<div class="saved-item"><p>No personal notes yet. Click the <strong>✎</strong> icon on any question to jot down exam tricks!</p></div>'}
      </div>
    `;

    main.querySelectorAll("[data-del-bm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.bookmarks[btn.dataset.delBm];
        saveState(); updateNavBadges(); renderSavedView();
      });
    });
    main.querySelectorAll("[data-del-note]").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.notes[btn.dataset.delNote];
        saveState(); updateNavBadges(); renderSavedView();
      });
    });
  }

  // ---------- 5. PROGRESS HUB ----------
  function renderProgressView() {
    const main = document.getElementById("mainContent");
    const doneCh = Object.keys(state.completedChapters).length;
    const totalCh = MANIFEST.chapters.length;
    const okQ = Object.keys(state.understood).length;
    const masteredV = Object.keys(state.vocabMastered).length;
    const totalHl = Object.values(state.highlights).reduce((a, b) => a + b.length, 0);

    main.innerHTML = `
      <div class="studio-wrap">
        <div class="page-head">
          <div>
            <h1>My Study Progress</h1>
            <p>আপনার পরীক্ষার প্রস্তুতির সম্পূর্ণ হিসাব ও ব্যাকআপ</p>
          </div>
          <div class="pill-group">
            <button type="button" class="btn-secondary" id="btnExportData">Export Backup JSON</button>
            <label class="btn-secondary" style="cursor:pointer">Import Backup<input type="file" id="inputImportData" accept=".json" hidden /></label>
          </div>
        </div>

        <div class="kpi-row">
          <div class="kpi-card"><strong>${doneCh}/${totalCh}</strong><span>Chapters Completed</span></div>
          <div class="kpi-card"><strong>${okQ}</strong><span>Questions Understood</span></div>
          <div class="kpi-card"><strong>${masteredV}</strong><span>Vocab Words Mastered</span></div>
          <div class="kpi-card"><strong>${totalHl}</strong><span>Text Highlights Saved</span></div>
          <div class="kpi-card"><strong>${state.streak.count}d</strong><span>Daily Study Streak</span></div>
        </div>

        <h2 style="font-family:var(--font-serif);margin-bottom:12px">Progress by Subject</h2>
        ${MANIFEST.subjects.map((s) => {
          const chs = MANIFEST.chapters.filter((c) => c.subjectKey === s.key);
          const d = chs.filter((c) => !!state.completedChapters[c.slug]).length;
          const pct = Math.round((d / chs.length) * 100);
          return `
            <div class="subj-prog-row">
              <div class="subj-prog-top">
                <span>${esc(s.name)} <small style="color:var(--ink-3)">(${esc(s.code)} · ${esc(s.bn)})</small></span>
                <span>${d}/${chs.length} (${pct}%)</span>
              </div>
              <div class="mini-progress" style="height:8px"><span style="width:${pct}%;background:${s.color}"></span></div>
            </div>
          `;
        }).join("")}

        <div class="saved-item" style="margin-top:24px;flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap">
          <div>
            <strong>Reset Study Progress</strong>
            <p>Clears bookmarks, notes, highlights, and completion marks on this browser.</p>
          </div>
          <button type="button" class="text-btn danger" id="btnResetAllProgress">Clear All Data</button>
        </div>
      </div>
    `;

    document.getElementById("btnExportData").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `ma-english-study-backup-${todayStr()}.json`;
      a.click();
      toast("Backup JSON downloaded!");
    });
    document.getElementById("inputImportData").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const imported = JSON.parse(String(reader.result));
          state = { ...structuredCloneSafe(DEFAULT_STATE), ...imported, prefs: { ...DEFAULT_PREFS, ...(imported.prefs || {}) } };
          saveState(); applyPrefs(); updateNavBadges(); renderProgressView();
          toast("Backup restored successfully!");
        } catch {
          toast("Invalid JSON backup file.");
        }
      };
      reader.readAsText(file);
    });
    document.getElementById("btnResetAllProgress").addEventListener("click", () => {
      if (!confirm("Reset all bookmarks, notes, highlights, and completed chapters?")) return;
      const keepPrefs = state.prefs;
      state = structuredCloneSafe(DEFAULT_STATE);
      state.prefs = keepPrefs;
      saveState(); updateNavBadges(); renderProgressView();
      toast("Study progress reset.");
    });
  }

  // ---------- Global Search Command Palette ----------
  async function openSearchModal() {
    document.getElementById("searchModal").hidden = false;
    const input = document.getElementById("globalSearchInput");
    input.focus();
    renderSearchResults(input.value);
    if (!searchIndex) await loadSearchIndex();
    if (!vocabBank) loadVocabBank().catch(() => {});
    renderSearchResults(input.value);
  }
  function closeSearchModal() {
    document.getElementById("searchModal").hidden = true;
  }
  function highlightMatch(text, query) {
    const safe = esc(text);
    if (!query || query.length < 2) return safe;
    return safe.replace(new RegExp(`(${escRegex(query)})`, "gi"), "<mark>$1</mark>");
  }
  function renderSearchResults(rawQ) {
    const box = document.getElementById("globalSearchResults");
    const q = (rawQ || "").trim().toLowerCase();
    if (!searchIndex) {
      box.innerHTML = '<div class="loading-state" style="padding:36px"><div class="spinner"></div><p>Loading search index…</p></div>';
      return;
    }
    if (!q) {
      box.innerHTML = `<p class="drawer-empty">Type a keyword, character name, poet, quote, or <strong>বাংলা শব্দ</strong> to search all ${MANIFEST.stats.questions.toLocaleString()} Q&amp;As and ${MANIFEST.stats.vocabUnique.toLocaleString()} words.</p>`;
      return;
    }

    if (searchFilter === "vocab") {
      const pool = vocabBank || [];
      const hits = pool.filter((v) => v.w.toLowerCase().includes(q) || v.e.toLowerCase().includes(q) || v.b.includes(q)).slice(0, 40);
      box.innerHTML = hits.length ? hits.map((v) => `
        <button type="button" class="sres-item" data-go-slug="${esc(v.c)}" data-go-item="">
          <div class="sres-meta">Vocabulary · ${esc(v.ct)}</div>
          <div class="sres-q">${highlightMatch(v.w, rawQ.trim())}</div>
          <div class="sres-a">${highlightMatch(v.e, rawQ.trim())} / <span style="font-family:var(--font-bn);color:var(--accent-ink)">${highlightMatch(v.b, rawQ.trim())}</span></div>
        </button>
      `).join("") : '<p class="drawer-empty">No vocabulary matches found.</p>';
    } else {
      const hits = [];
      for (const e of searchIndex) {
        const r = Number(e.r || 3);
        if (searchFilter === "star5") { if (r < 5) continue; }
        else if (searchFilter === "star4") { if (r < 4) continue; }
        else if (searchFilter !== "all" && e.k !== searchFilter) continue;
        if (e.q.toLowerCase().includes(q) || e.a.toLowerCase().includes(q) || e.t.toLowerCase().includes(q)) {
          hits.push(e);
          if (hits.length >= 60) break;
        }
      }
      hits.sort((a, b) => (b.r || 3) - (a.r || 3));
      box.innerHTML = hits.length ? hits.slice(0, 45).map((e) => `
        <button type="button" class="sres-item" data-go-slug="${esc(e.c)}" data-go-item="${esc(e.id)}">
          <div class="sres-meta">${esc(e.t)} · ${esc(e.sec)} <span class="sres-rate">${"★".repeat(e.r || 3)}</span></div>
          <div class="sres-q">${e.num ? esc(e.num) + ". " : ""}${highlightMatch(e.q, rawQ.trim())}</div>
          <div class="sres-a">${highlightMatch(e.a, rawQ.trim())}</div>
        </button>
      `).join("") : '<p class="drawer-empty">No matching questions or summaries found.</p>';
    }

    box.querySelectorAll("[data-go-slug]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const s = btn.dataset.goSlug;
        const it = btn.dataset.goItem;
        closeSearchModal();
        location.hash = it ? `#/read/${s}::${it}` : `#/read/${s}`;
      });
    });
  }

  // ---------- Note Modal ----------
  function openNoteModal(itemId, slug, title, qText) {
    activeNoteTarget = { itemId, slug, title, q: qText };
    document.getElementById("noteQuestionPreview").textContent = qText;
    document.getElementById("noteTextarea").value = state.notes[itemId]?.text || "";
    document.getElementById("noteModal").hidden = false;
    document.getElementById("noteTextarea").focus();
  }
  function closeNoteModal() {
    document.getElementById("noteModal").hidden = true;
    activeNoteTarget = null;
  }

  // ---------- Lightbox ----------
  function openLightbox(src, caption) {
    document.getElementById("lightboxImg").src = src;
    document.getElementById("lightboxCaption").textContent = caption;
    document.getElementById("lightboxModal").hidden = false;
  }

  // ---------- Web Speech API Read Aloud ----------
  function stopSpeech() {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    document.querySelectorAll(".speaking").forEach((el) => el.classList.remove("speaking"));
    activeSpeakingId = null;
  }
  function toggleSpeak(id, text, btn) {
    if (!("speechSynthesis" in window)) {
      toast("Text-to-speech is not supported in this browser.");
      return;
    }
    if (activeSpeakingId === id) {
      stopSpeech();
      return;
    }
    stopSpeech();
    // Strip Bengali parenthetical glosses for smoother English voice narration
    const clean = text.replace(/\([^()]*[\u0980-\u09FF][^()]*\)/g, " ").replace(/\s+/g, " ").slice(0, 4500);
    const utt = new SpeechSynthesisUtterance(clean);
    utt.lang = "en-US";
    utt.rate = 0.96;
    utt.onend = () => { stopSpeech(); };
    utt.onerror = () => { stopSpeech(); };
    activeSpeakingId = id;
    btn?.classList.add("speaking");
    window.speechSynthesis.speak(utt);
  }

  // ---------- Pomodoro Timer ----------
  function formatTime(sec) {
    const m = Math.floor(sec / 60).toString().padStart(2, "0");
    const s = (sec % 60).toString().padStart(2, "0");
    return `${m}:${s}`;
  }
  function updateTimerUI() {
    const txt = formatTime(timerRemaining);
    document.getElementById("timerDisplay").textContent = txt;
    document.getElementById("timerBigDisplay").textContent = txt;
    document.getElementById("timerModeLabel").textContent = timerMode;
    document.getElementById("btnTimerToggle").classList.toggle("running", !!timerInterval);
    document.getElementById("btnTimerStart").textContent = timerInterval ? "Pause" : "Start";
    const t = todayStr();
    const count = state.timerToday.date === t ? state.timerToday.count : 0;
    document.getElementById("timerSessionsToday").textContent = `Completed today: ${count} session${count === 1 ? "" : "s"}`;
  }
  function toggleTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    } else {
      timerInterval = setInterval(() => {
        timerRemaining--;
        if (timerRemaining <= 0) {
          clearInterval(timerInterval);
          timerInterval = null;
          timerRemaining = timerDuration;
          const t = todayStr();
          if (state.timerToday.date !== t) state.timerToday = { date: t, count: 0 };
          if (timerMode !== "Short Break") state.timerToday.count++;
          saveState();
          toast(`${timerMode} finished! Great job.`);
        }
        updateTimerUI();
      }, 1000);
    }
    updateTimerUI();
  }

  // ---------- Zen Mode & Theme Cycle ----------
  function toggleZenMode() {
    const on = document.body.classList.toggle("zen-mode");
    document.getElementById("btnZenExit").hidden = !on;
    toast(on ? "Focus Mode ON (press F to exit)" : "Focus Mode OFF");
  }
  function cycleTheme() {
    const i = THEMES.indexOf(state.prefs.theme);
    state.prefs.theme = THEMES[(i + 1) % THEMES.length];
    saveState(); applyPrefs();
    toast(`Theme: ${state.prefs.theme[0].toUpperCase() + state.prefs.theme.slice(1)}`);
  }

  // ---------- Scroll Tracking ----------
  window.addEventListener("scroll", () => {
    const docH = document.documentElement.scrollHeight - window.innerHeight;
    const pct = docH > 0 ? Math.min(100, Math.max(0, (window.scrollY / docH) * 100)) : 0;
    document.getElementById("readProgressBar").style.width = `${currentRoute.view === "read" ? pct : 0}%`;
    document.getElementById("btnBackToTop").hidden = window.scrollY < 450;

    if (currentRoute.view === "read" && currentChapter && Date.now() - lastScrollSave > 1500) {
      lastScrollSave = Date.now();
      state.lastRead = { slug: currentChapter.slug, title: currentChapter.title, scrollPct: Math.round(pct), ts: Date.now() };
      saveState();
    }
    // Hide selection toolbar on scroll
    document.getElementById("selectionBar").hidden = true;
  }, { passive: true });

  // ---------- Wire Global Controls ----------
  function wireControls() {
    // Sidebars
    const isMobile = () => window.innerWidth <= 900;
    const isNarrowRight = () => window.innerWidth <= 1180;
    document.getElementById("btnSidebarToggle").addEventListener("click", () => {
      if (isMobile()) {
        const open = document.body.classList.toggle("left-mobile-open");
        document.body.classList.remove("right-mobile-open");
        document.body.classList.toggle("drawer-open-lock", open);
        document.getElementById("sidebarBackdrop").hidden = !open;
      } else {
        document.body.classList.toggle("left-collapsed");
      }
    });
    document.getElementById("btnRightDrawerToggle").addEventListener("click", () => {
      if (isNarrowRight()) {
        const open = document.body.classList.toggle("right-mobile-open");
        document.body.classList.remove("left-mobile-open");
        document.body.classList.toggle("drawer-open-lock", open);
        document.getElementById("sidebarBackdrop").hidden = !open;
      } else {
        document.body.classList.toggle("right-collapsed");
      }
    });
    document.getElementById("sidebarBackdrop").addEventListener("click", closeMobileSidebars);

    // Drawer tabs
    document.querySelectorAll(".drawer-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        activeDrawerTab = tab.dataset.dtab;
        document.querySelectorAll(".drawer-tab").forEach((t) => t.classList.toggle("active", t === tab));
        if (currentChapter) renderDrawerForChapter(currentChapter);
      });
    });

    // Sidebar filter
    document.getElementById("sidebarSearch").addEventListener("input", (e) => renderSidebarTree(e.target.value));

    // Popovers
    const settingsPop = document.getElementById("settingsPopover");
    const timerPop = document.getElementById("timerPopover");
    document.getElementById("btnSettingsToggle").addEventListener("click", (e) => {
      e.stopPropagation();
      timerPop.hidden = true;
      settingsPop.hidden = !settingsPop.hidden;
    });
    document.getElementById("btnTimerToggle").addEventListener("click", (e) => {
      e.stopPropagation();
      settingsPop.hidden = true;
      timerPop.hidden = !timerPop.hidden;
    });
    document.querySelectorAll("[data-close-popover]").forEach((b) => {
      b.addEventListener("click", () => { settingsPop.hidden = true; timerPop.hidden = true; });
    });
    document.addEventListener("click", (e) => {
      if (!settingsPop.hidden && !e.target.closest("#settingsPopover") && !e.target.closest("#btnSettingsToggle")) settingsPop.hidden = true;
      if (!timerPop.hidden && !e.target.closest("#timerPopover") && !e.target.closest("#btnTimerToggle")) timerPop.hidden = true;
      if (!e.target.closest("#selectionBar") && window.getSelection()?.isCollapsed) document.getElementById("selectionBar").hidden = true;
    });

    // Settings bindings
    document.getElementById("btnThemeCycle").addEventListener("click", cycleTheme);
    document.getElementById("btnZenToggle").addEventListener("click", toggleZenMode);
    document.getElementById("btnZenExit").addEventListener("click", toggleZenMode);
    document.getElementById("btnBackToTop").addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));

    document.querySelectorAll("[data-set-theme]").forEach((b) => b.addEventListener("click", () => { state.prefs.theme = b.dataset.setTheme; saveState(); applyPrefs(); }));
    document.querySelectorAll("[data-set-font]").forEach((b) => b.addEventListener("click", () => { state.prefs.font = b.dataset.setFont; saveState(); applyPrefs(); }));
    document.querySelectorAll("[data-set-leading]").forEach((b) => b.addEventListener("click", () => { state.prefs.leading = b.dataset.setLeading; saveState(); applyPrefs(); }));
    document.querySelectorAll("[data-set-width]").forEach((b) => b.addEventListener("click", () => { state.prefs.width = b.dataset.setWidth; saveState(); applyPrefs(); }));
    document.querySelectorAll("[data-set-vocab]").forEach((b) => b.addEventListener("click", () => { state.prefs.vocab = b.dataset.setVocab; saveState(); applyPrefs(); }));
    document.getElementById("fontSizeSlider").addEventListener("input", (e) => { state.prefs.size = Number(e.target.value); saveState(); applyPrefs(); });
    document.getElementById("btnFontDec").addEventListener("click", () => { state.prefs.size = Math.max(14, state.prefs.size - 1); saveState(); applyPrefs(); });
    document.getElementById("btnFontInc").addEventListener("click", () => { state.prefs.size = Math.min(24, state.prefs.size + 1); saveState(); applyPrefs(); });
    document.getElementById("toggleSelfTest").addEventListener("change", (e) => { state.prefs.selfTest = e.target.checked; saveState(); applyPrefs(); });
    document.getElementById("btnResetSettings").addEventListener("click", () => { state.prefs = { ...DEFAULT_PREFS }; saveState(); applyPrefs(); toast("Display settings reset."); });

    // Timer bindings
    document.getElementById("btnTimerStart").addEventListener("click", toggleTimer);
    document.getElementById("btnTimerReset").addEventListener("click", () => {
      clearInterval(timerInterval); timerInterval = null; timerRemaining = timerDuration; updateTimerUI();
    });
    document.querySelectorAll("[data-timer-min]").forEach((b) => {
      b.addEventListener("click", () => {
        clearInterval(timerInterval); timerInterval = null;
        timerDuration = Number(b.dataset.timerMin) * 60;
        timerRemaining = timerDuration;
        timerMode = b.dataset.timerMode;
        updateTimerUI();
      });
    });

    // Search modal bindings
    document.getElementById("btnOpenSearch").addEventListener("click", openSearchModal);
    document.getElementById("btnCloseSearch").addEventListener("click", closeSearchModal);
    document.getElementById("searchModal").addEventListener("click", (e) => { if (e.target.id === "searchModal") closeSearchModal(); });
    let searchDeb = null;
    document.getElementById("globalSearchInput").addEventListener("input", (e) => {
      clearTimeout(searchDeb);
      searchDeb = setTimeout(() => renderSearchResults(e.target.value), 120);
    });
    document.querySelectorAll("[data-sfilter]").forEach((b) => {
      b.addEventListener("click", () => {
        searchFilter = b.dataset.sfilter;
        document.querySelectorAll("[data-sfilter]").forEach((x) => x.classList.toggle("active", x === b));
        renderSearchResults(document.getElementById("globalSearchInput").value);
      });
    });

    // Note modal bindings
    document.getElementById("btnCloseNote").addEventListener("click", closeNoteModal);
    document.getElementById("btnCancelNote").addEventListener("click", closeNoteModal);
    document.getElementById("noteModal").addEventListener("click", (e) => { if (e.target.id === "noteModal") closeNoteModal(); });
    document.getElementById("btnSaveNote").addEventListener("click", () => {
      if (!activeNoteTarget) return;
      const val = document.getElementById("noteTextarea").value.trim();
      const { itemId, slug, title, q } = activeNoteTarget;
      if (val) state.notes[itemId] = { slug, title, q, text: val, ts: Date.now() };
      else delete state.notes[itemId];
      saveState(); updateNavBadges();
      // Update note display in DOM immediately
      const card = document.getElementById("item-" + itemId);
      if (card) {
        card.querySelector(".qa-note-box")?.remove();
        if (val) {
          const box = document.createElement("div");
          box.className = "qa-note-box";
          box.innerHTML = `<strong>Note:</strong><span>${esc(val)}</span>`;
          card.appendChild(box);
        }
      }
      closeNoteModal();
      toast(val ? "Personal note saved!" : "Note removed.");
    });
    document.getElementById("btnDeleteNote").addEventListener("click", () => {
      if (!activeNoteTarget) return;
      delete state.notes[activeNoteTarget.itemId];
      saveState(); updateNavBadges();
      document.getElementById("item-" + activeNoteTarget.itemId)?.querySelector(".qa-note-box")?.remove();
      closeNoteModal();
      toast("Note deleted.");
    });

    // Lightbox close
    document.getElementById("btnCloseLightbox").addEventListener("click", () => (document.getElementById("lightboxModal").hidden = true));
    document.getElementById("lightboxModal").addEventListener("click", (e) => {
      if (e.target.id === "lightboxModal") document.getElementById("lightboxModal").hidden = true;
    });

    // Global keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault(); openSearchModal(); return;
      }
      if (e.key === "Escape") {
        closeSearchModal(); closeNoteModal();
        document.getElementById("lightboxModal").hidden = true;
        settingsPop.hidden = true; timerPop.hidden = true;
        return;
      }
      if (inInput) return;
      if (e.key === "/") { e.preventDefault(); openSearchModal(); }
      else if (e.key.toLowerCase() === "t") { cycleTheme(); }
      else if (e.key.toLowerCase() === "f") { toggleZenMode(); }
      else if (e.key === "[" && currentChapter) {
        const i = MANIFEST.chapters.findIndex((c) => c.slug === currentChapter.slug);
        if (i > 0) location.hash = `#/read/${MANIFEST.chapters[i - 1].slug}`;
      } else if (e.key === "]" && currentChapter) {
        const i = MANIFEST.chapters.findIndex((c) => c.slug === currentChapter.slug);
        if (i >= 0 && i < MANIFEST.chapters.length - 1) location.hash = `#/read/${MANIFEST.chapters[i + 1].slug}`;
      }
    });

    window.addEventListener("hashchange", navigate);
  }

  // ---------- Boot ----------
  // Collapse right drawer cleanly on library page initially for maximum breathing room
  applyPrefs();
  updateTimerUI();
  wireControls();
  navigate();
})();
