(() => {
  "use strict";

  const STORAGE_KEY = "pldc_ute_state_v2";
  const DATA = window.PLDC_DATA || { meta: {}, chapters: [], exams: [], questions: [] };
  const qById = new Map(DATA.questions.map((q) => [q.id, q]));
  const chapById = new Map(DATA.chapters.map((c) => [c.id, c]));
  const subTitleMap = new Map();
  DATA.chapters.forEach((c) => c.subtopics.forEach((s) => subTitleMap.set(s.id, s.title)));

  const SOURCES = [
    { id: "all", icon: "📚", name: "Tất cả bộ đề", short: "Tất cả", match: () => true },
    { id: "exam", icon: "📝", name: "4 Đề thi chính thức", short: "Mã 01-05", match: (q) => !!q.isExam },
    { id: "bank450", icon: "📄", name: "Bộ 450 câu đề cương", short: "450 câu", match: (q) => !!q.is450 },
    { id: "web_ute", icon: "🌐", name: "Web UTE (GT 2023)", short: `${DATA.meta.webUteAdded || 0} câu mới`, match: (q) => !!q.isWebUteNew },
    { id: "gemini_lms", icon: "✨", name: "LMS từ Gemini", short: `${DATA.meta.geminiAdded || 0} câu mới`, match: (q) => !!q.isGeminiNew },
  ];

  const CHAP_SHORT = {
    ch1: "Ch.1: Nhà nước",
    ch2: "Ch.2: Pháp luật",
    ch3: "Ch.3: Luật Hình sự",
    ch4: "Ch.4: Luật Dân sự",
    ch5: "Ch.5: Luật Lao động",
    ch6: "Ch.6: Hôn nhân & GĐ",
    ch7: "Ch.7: Chống tham nhũng",
    ch8: "Ch.8: Quyền con người",
    ch9: "Mở rộng: Ngành luật",
  };

  const state = {
    darkMode: false,
    keyMode: "verified", // "verified" | "original"
    displayMode: "single", // "single" | "list"
    activeTab: "practice",
    activeSource: "all",
    activeType: "all", // "all" | "theory" | "case"
    currentChapter: "all",
    currentSubtopic: "all",
    currentIndex: 0,
    shuffleQ: false,
    shuffleOpts: false,
    lookupShowAns: true,
    reviewFilter: "all", // "all" | "wrong" | "bookmark"
    listLimit: 40,
    customSubset: null, // { title, ids: [] } | null
    answers: {}, // canonicalId -> original option key ("A".."D")
    bookmarks: {}, // canonicalId -> true
  };

  let practiceItems = []; // [{ raw, displayOptions, verifiedDisp, originalDisp }]
  let shuffledOptsCache = new Map(); // canonicalId -> displayOptions

  let examState = {
    active: false,
    submitted: false,
    title: "",
    items: [], // [{ raw, displayOptions, verifiedDisp, originalDisp, selectedDisp: null, flagged: false }]
    onlyWrongAfterSubmit: false,
    remainingSeconds: 0,
    timerId: null,
  };

  function loadState() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      if (typeof raw.darkMode === "boolean") state.darkMode = raw.darkMode;
      if (raw.keyMode === "verified" || raw.keyMode === "original") state.keyMode = raw.keyMode;
      if (raw.displayMode === "single" || raw.displayMode === "list") state.displayMode = raw.displayMode;
      if (SOURCES.some((s) => s.id === raw.activeSource)) state.activeSource = raw.activeSource;
      if (["all", "theory", "case"].includes(raw.activeType)) state.activeType = raw.activeType;
      if (raw.currentChapter) state.currentChapter = raw.currentChapter;
      if (raw.currentSubtopic) state.currentSubtopic = raw.currentSubtopic;
      if (typeof raw.currentIndex === "number") state.currentIndex = Math.max(0, raw.currentIndex);
      if (raw.answers && typeof raw.answers === "object") state.answers = raw.answers;
      if (raw.bookmarks && typeof raw.bookmarks === "object") state.bookmarks = raw.bookmarks;
    } catch (_) {}
  }

  function saveState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          darkMode: state.darkMode,
          keyMode: state.keyMode,
          displayMode: state.displayMode,
          activeSource: state.activeSource,
          activeType: state.activeType,
          currentChapter: state.currentChapter,
          currentSubtopic: state.currentSubtopic,
          currentIndex: state.currentIndex,
          answers: state.answers,
          bookmarks: state.bookmarks,
        })
      );
    } catch (_) {}
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normalizeVi(str) {
    return String(str ?? "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d");
  }

  function shuffleArray(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function getActiveCorrectOrigKey(q) {
    return state.keyMode === "verified" ? q.verifiedAnswer : (q.originalAnswer || q.verifiedAnswer);
  }

  function isAnswerCorrect(q, chosenOrigKey) {
    if (!chosenOrigKey) return false;
    return chosenOrigKey === getActiveCorrectOrigKey(q);
  }

  function auditTagHtml(status) {
    if (status === "MATCH") return `<span class="tag-badge tag-green">✓ Khớp Luật/GT</span>`;
    if (status === "MISMATCH") return `<span class="tag-badge tag-rose">✗ Sai đáp án gốc</span>`;
    if (status === "OUTDATED_LAW") return `<span class="tag-badge tag-amber">⏳ Luật cũ đã sửa</span>`;
    if (status === "AMBIGUOUS") return `<span class="tag-badge tag-purple">⚠ Tranh cãi</span>`;
    return "";
  }

  function buildWrongExplainHtml(q, chosenOrig, chosenDisp, correctOrig) {
    if (!chosenOrig || chosenOrig === correctOrig) return "";
    const reason = q.wrongExplanations && q.wrongExplanations[chosenOrig];
    if (!reason) {
      if (state.keyMode === "original" && chosenOrig === q.verifiedAnswer) {
        return `
          <div class="wrong-explain-box animate-fade-in">
            <div class="wrong-explain-head">ℹ️ Lưu ý về phương án ${esc(chosenDisp || chosenOrig)}</div>
            <div class="wrong-explain-body">Phương án bạn chọn thực tế đúng theo Luật &amp; Giáo trình — chỉ khác với đáp án in sai trong file gốc. Xem đối chiếu bên dưới.</div>
          </div>
        `;
      }
      return "";
    }
    return `
      <div class="wrong-explain-box animate-fade-in">
        <div class="wrong-explain-head">❌ Vì sao phương án ${esc(chosenDisp || chosenOrig)} chưa đúng?</div>
        <div class="wrong-explain-body">${esc(reason)}</div>
      </div>
    `;
  }

  function buildOtherWrongsHtml(q, displayOptions, excludeOrigKeys) {
    if (!q.wrongExplanations || !Array.isArray(displayOptions)) return "";
    const excl = new Set((excludeOrigKeys || []).filter(Boolean));
    const others = displayOptions.filter((o) => !excl.has(o.origKey) && q.wrongExplanations[o.origKey]);
    if (!others.length) return "";
    return `
      <details class="other-wrongs-details">
        <summary>🔍 Phân tích ${others.length} phương án sai còn lại</summary>
        <ul class="other-wrongs-list">
          ${others.map((o) => `<li><strong>${esc(o.key)}. ${esc(o.text)}</strong>: ${esc(q.wrongExplanations[o.origKey])}</li>`).join("")}
        </ul>
      </details>
    `;
  }

  function sourceTagsHtml(q) {
    const labels = q.sourceLabels || (q.examCode ? [`Mã đề ${q.examCode} · Câu ${q.examQNum}`] : []);
    return labels.slice(0, 2).map((l) => `<span class="q-chap-pill">${esc(l)}</span>`).join(" ");
  }

  function getDisplayOptions(rawItem, useShuffle, useCache) {
    const cid = rawItem.canonicalId || rawItem.id;
    const allow = useShuffle && rawItem.canShuffleOptions !== false;
    if (!allow) {
      return rawItem.options.map((o) => ({ key: o.key, origKey: o.key, text: o.text }));
    }
    if (useCache && shuffledOptsCache.has(cid)) return shuffledOptsCache.get(cid);
    const letters = ["A", "B", "C", "D"];
    const ordered = shuffleArray(rawItem.options).map((o, i) => ({
      key: letters[i] || o.key,
      origKey: o.key,
      text: o.text,
    }));
    if (useCache) shuffledOptsCache.set(cid, ordered);
    return ordered;
  }

  function mapOrigToDisp(displayOptions, origKey) {
    const found = displayOptions.find((o) => o.origKey === origKey);
    return found ? found.key : origKey;
  }

  function getSourcePool(sourceId = state.activeSource, typeId = state.activeType) {
    const src = SOURCES.find((s) => s.id === sourceId) || SOURCES[0];
    return DATA.questions.filter((q) => {
      if (!src.match(q)) return false;
      if (typeId !== "all" && q.qType !== typeId) return false;
      return true;
    });
  }

  function getPracticeBaseList() {
    if (state.customSubset) {
      return state.customSubset.ids.map((id) => qById.get(id)).filter(Boolean);
    }
    let list = getSourcePool();
    if (state.currentChapter !== "all") {
      list = list.filter((q) => q.chapter === state.currentChapter);
    }
    if (state.currentSubtopic !== "all") {
      list = list.filter((q) => q.subtopic === state.currentSubtopic);
    }
    return list;
  }

  function rebuildPracticeItems(resetIndex = false) {
    const base = getPracticeBaseList();
    const ordered = state.shuffleQ ? shuffleArray(base) : base;
    practiceItems = ordered.map((q) => {
      const displayOptions = getDisplayOptions(q, state.shuffleOpts, true);
      return {
        raw: q,
        displayOptions,
        verifiedDisp: mapOrigToDisp(displayOptions, q.verifiedAnswer),
        originalDisp: q.originalAnswer ? mapOrigToDisp(displayOptions, q.originalAnswer) : "",
      };
    });
    if (resetIndex || state.currentIndex >= practiceItems.length) {
      state.currentIndex = 0;
    }
  }

  /* ================= THEME & HEADER ================= */
  function applyTheme() {
    document.documentElement.classList.toggle("dark", state.darkMode);
    document.getElementById("themeIcon").textContent = state.darkMode ? "☀️" : "🌙";
  }

  function updateHeaderBadges() {
    const total = DATA.questions.length;
    const flagged = DATA.questions.filter((q) => q.auditStatus !== "MATCH").length;
    let wrongCount = 0;
    let bmCount = 0;
    DATA.questions.forEach((q) => {
      const a = state.answers[q.id];
      if (a && !isAnswerCorrect(q, a)) wrongCount++;
      if (state.bookmarks[q.id]) bmCount++;
    });
    const reviewTotal = new Set([
      ...DATA.questions.filter((q) => state.answers[q.id] && !isAnswerCorrect(q, state.answers[q.id])).map((q) => q.id),
      ...DATA.questions.filter((q) => state.bookmarks[q.id]).map((q) => q.id),
    ]).size;

    const poolLen = getSourcePool().length;
    document.getElementById("tab-btn-practice").textContent = `🎯 Ôn tập (${poolLen} câu)`;
    document.getElementById("badge-review-count").textContent = reviewTotal;
    document.getElementById("mob-badge-review-count").textContent = reviewTotal;
    document.getElementById("badge-audit-count").textContent = flagged;
    document.getElementById("mob-badge-audit-count").textContent = flagged;

    document.getElementById("btnKeyVerified").classList.toggle("active", state.keyMode === "verified");
    document.getElementById("btnKeyOriginal").classList.toggle("active", state.keyMode === "original");
  }

  /* ================= LEFT SIDEBAR & DRAWER ================= */
  function renderSidebars() {
    const cardsHtml = SOURCES.map((s) => {
      const qs = DATA.questions.filter(s.match);
      let ans = 0, ok = 0;
      qs.forEach((q) => {
        const a = state.answers[q.id];
        if (a) { ans++; if (isAnswerCorrect(q, a)) ok++; }
      });
      const pct = qs.length ? Math.round((ans / qs.length) * 100) : 0;
      const active = s.id === state.activeSource;
      return `
        <button type="button" class="source-card ${active ? "active" : ""}" data-source="${s.id}">
          <div class="source-top">
            <div class="source-left">
              <span class="source-ico">${s.icon}</span>
              <div style="min-width:0;">
                <div class="source-name">${esc(s.name)}</div>
                <div class="source-meta">${qs.length} câu • ${esc(s.short)}</div>
              </div>
            </div>
            ${active ? `<span class="active-dot"></span>` : ""}
          </div>
          <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
          <div class="source-foot">
            <span>Tiến độ: <strong>${ans}/${qs.length}</strong> (${pct}%)</span>
            <span class="source-ok">Đúng: ${ok}</span>
          </div>
        </button>
      `;
    }).join("");

    const typeHtml = `
      <div class="type-label">Loại câu hỏi</div>
      <div class="type-pills">
        ${[["all", "Tất cả"], ["theory", "Lý thuyết"], ["case", "Tình huống"]].map(([val, lbl]) =>
          `<button type="button" class="type-pill ${state.activeType === val ? "active" : ""}" data-type="${val}">${lbl}</button>`
        ).join("")}
      </div>
    `;

    const pool = getSourcePool();
    let ans = 0, ok = 0, bad = 0, bm = 0;
    pool.forEach((q) => {
      const a = state.answers[q.id];
      if (a) { ans++; if (isAnswerCorrect(q, a)) ok++; else bad++; }
      if (state.bookmarks[q.id]) bm++;
    });
    const acc = ans ? Math.round((ok / ans) * 100) : 0;
    const statsHtml = `
      <div class="side-stats-head">
        <span>📊 Thống kê bộ đang chọn</span>
        <span class="side-acc">${acc}% đúng</span>
      </div>
      <div class="side-stats-grid">
        <div class="side-tile">
          <div class="side-tile-lbl">Đã hoàn thành</div>
          <div class="side-tile-val">${ans} / ${pool.length}</div>
        </div>
        <div class="side-tile">
          <div class="side-tile-lbl">Cần ôn lại</div>
          <div class="side-tile-val rose">${bad} sai • ${bm} ⭐</div>
        </div>
      </div>
      <button type="button" class="btn-reset-all" data-action="reset-all">🗑️ Xóa toàn bộ tiến độ</button>
    `;

    ["desktopSourceList", "mobileSourceList"].forEach((id) => {
      const el = document.getElementById(id);
      el.innerHTML = cardsHtml;
      el.querySelectorAll(".source-card").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.activeSource = btn.dataset.source;
          state.customSubset = null;
          state.currentChapter = "all";
          state.currentSubtopic = "all";
          state.currentIndex = 0;
          closeDrawer();
          rebuildPracticeItems(true);
          saveState();
          refreshAll();
        });
      });
    });

    ["desktopTypeBox", "mobileTypeBox"].forEach((id) => {
      const el = document.getElementById(id);
      el.innerHTML = typeHtml;
      el.querySelectorAll(".type-pill").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.activeType = btn.dataset.type;
          state.customSubset = null;
          state.currentIndex = 0;
          rebuildPracticeItems(true);
          saveState();
          refreshAll();
        });
      });
    });

    ["desktopSidebarStats", "mobileSidebarStats"].forEach((id) => {
      const el = document.getElementById(id);
      el.innerHTML = statsHtml;
      el.querySelector('[data-action="reset-all"]').addEventListener("click", () => {
        if (!confirm("Xóa toàn bộ đáp án đã làm và các câu đã đánh dấu?")) return;
        state.answers = {};
        state.bookmarks = {};
        state.currentIndex = 0;
        saveState();
        refreshAll();
      });
    });
  }

  function openDrawer() {
    document.getElementById("mobileSubjectDrawer").classList.add("open");
    document.getElementById("mobileSidebarBackdrop").classList.remove("hidden");
  }
  function closeDrawer() {
    document.getElementById("mobileSubjectDrawer").classList.remove("open");
    document.getElementById("mobileSidebarBackdrop").classList.add("hidden");
  }

  /* ================= TAB NAVIGATION ================= */
  function switchTab(tab) {
    state.activeTab = tab;
    ["practice", "exam", "lookup", "review", "audit"].forEach((t) => {
      document.getElementById(`view-${t}`).classList.toggle("hidden", t !== tab);
      document.getElementById(`tab-btn-${t}`).classList.toggle("active", t === tab);
      document.getElementById(`mob-tab-btn-${t}`).classList.toggle("active", t === tab);
    });
    if (tab === "practice") renderPracticeTab();
    else if (tab === "exam") renderExamTab();
    else if (tab === "lookup") renderLookupList();
    else if (tab === "review") renderReviewList();
    else if (tab === "audit") renderAuditList();
  }

  /* ================= TAB 1: PRACTICE ================= */
  function renderPracticeTab() {
    const pool = getSourcePool();
    const srcMeta = SOURCES.find((s) => s.id === state.activeSource) || SOURCES[0];
    const chapCountWithData = DATA.chapters.filter((c) => pool.some((q) => q.chapter === c.id)).length;

    document.getElementById("practiceScopeHeading").textContent =
      `📚 Chọn phạm vi ôn tập (${chapCountWithData} Chương • ${pool.length} câu)`;
    document.getElementById("practiceScopeDesc").textContent =
      `Nguồn đang chọn: ${srcMeta.name}${state.activeType === "theory" ? " · Chỉ Lý thuyết" : state.activeType === "case" ? " · Chỉ Tình huống" : ""}`;

    // Controls state
    document.getElementById("btnModeSingle").classList.toggle("active", state.displayMode === "single");
    document.getElementById("btnModeList").classList.toggle("active", state.displayMode === "list");

    const shufQBtn = document.getElementById("btnShufflePractice");
    shufQBtn.textContent = `🔀 Trộn câu: ${state.shuffleQ ? "Bật" : "Tắt"}`;
    shufQBtn.classList.toggle("is-on", state.shuffleQ);

    const shufOBtn = document.getElementById("btnShuffleOpts");
    shufOBtn.textContent = `🎲 Trộn đáp án: ${state.shuffleOpts ? "Bật" : "Tắt"}`;
    shufOBtn.classList.toggle("is-on", state.shuffleOpts);

    // Custom subset banner
    const banner = document.getElementById("subsetBanner");
    if (state.customSubset) {
      banner.classList.remove("hidden");
      document.getElementById("subsetBannerText").textContent =
        `🎯 Đang ôn tập nhóm tùy chọn: ${state.customSubset.title} (${practiceItems.length} câu)`;
    } else {
      banner.classList.add("hidden");
    }

    // Chapter Grid
    const grid = document.getElementById("chapterGrid");
    grid.classList.toggle("hidden", !!state.customSubset);
    const tileData = [{ id: "all", name: "Tất cả", qs: pool }];
    DATA.chapters.forEach((c) => {
      const qs = pool.filter((q) => q.chapter === c.id);
      if (qs.length) tileData.push({ id: c.id, name: CHAP_SHORT[c.id] || c.title, qs });
    });

    grid.innerHTML = tileData.map((t) => {
      let ans = 0;
      t.qs.forEach((q) => { if (state.answers[q.id]) ans++; });
      const pct = t.qs.length ? Math.round((ans / t.qs.length) * 100) : 0;
      const active = state.currentChapter === t.id && !state.customSubset;
      return `
        <button type="button" class="chap-tile ${active ? "active" : ""}" data-chap="${t.id}">
          <div class="chap-top">
            <span class="chap-name">${esc(t.name)}</span>
            <span class="chap-pill">${t.qs.length} câu</span>
          </div>
          <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
          <div class="chap-foot">
            <span>${t.id === "all" ? "Toàn bộ phạm vi" : `${DATA.chapters.find((c) => c.id === t.id).subtopics.filter((s) => t.qs.some((q) => q.subtopic === s.id)).length} dạng bài`}</span>
            <span>Làm: <strong>${ans}/${t.qs.length}</strong></span>
          </div>
        </button>
      `;
    }).join("");

    grid.querySelectorAll(".chap-tile").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.customSubset = null;
        state.currentChapter = btn.dataset.chap;
        state.currentSubtopic = "all";
        state.currentIndex = 0;
        state.listLimit = 40;
        rebuildPracticeItems(true);
        saveState();
        renderPracticeTab();
      });
    });

    // Subtopic bar
    const subBar = document.getElementById("subtopicBar");
    if (state.currentChapter !== "all" && !state.customSubset) {
      const chapObj = chapById.get(state.currentChapter);
      const chapQs = pool.filter((q) => q.chapter === state.currentChapter);
      const activeSubs = chapObj ? chapObj.subtopics.filter((s) => chapQs.some((q) => q.subtopic === s.id)) : [];
      if (activeSubs.length > 0) {
        subBar.classList.remove("hidden");
        subBar.innerHTML =
          `<span style="font-size:0.72rem;font-weight:700;color:var(--text-muted);margin-right:4px;">Dạng bài:</span>` +
          `<button type="button" class="sub-chip ${state.currentSubtopic === "all" ? "active" : ""}" data-sub="all">Tất cả (${chapQs.length})</button>` +
          activeSubs.map((s) => {
            const cnt = chapQs.filter((q) => q.subtopic === s.id).length;
            return `<button type="button" class="sub-chip ${state.currentSubtopic === s.id ? "active" : ""}" data-sub="${s.id}">${esc(s.id)} · ${esc(s.title)} (${cnt})</button>`;
          }).join("");
        subBar.querySelectorAll(".sub-chip").forEach((b) => {
          b.addEventListener("click", () => {
            state.currentSubtopic = b.dataset.sub;
            state.currentIndex = 0;
            state.listLimit = 40;
            rebuildPracticeItems(true);
            saveState();
            renderPracticeTab();
          });
        });
      } else {
        subBar.classList.add("hidden");
      }
    } else {
      subBar.classList.add("hidden");
    }

    renderPracticeWorkspace();
  }

  function buildPracticeCardHtml(item, idx, total, showNav) {
    const q = item.raw;
    const chosenOrig = state.answers[q.id];
    const isAnswered = !!chosenOrig;
    const correctOrig = getActiveCorrectOrigKey(q);
    const correctDisp = mapOrigToDisp(item.displayOptions, correctOrig);
    const chosenDisp = chosenOrig ? mapOrigToDisp(item.displayOptions, chosenOrig) : null;
    const isBm = !!state.bookmarks[q.id];
    const isOk = chosenOrig === correctOrig;
    const chapShort = CHAP_SHORT[q.chapter] || q.chapter;

    const optsHtml = item.displayOptions.map((o) => {
      const cls = ["opt-btn"];
      let statusHtml = "";
      if (isAnswered) {
        cls.push("locked");
        if (o.origKey === correctOrig) {
          cls.push("is-correct");
          statusHtml = `<span class="opt-status">✓ Đáp án đúng</span>`;
        } else if (o.origKey === chosenOrig) {
          cls.push("is-wrong");
          statusHtml = `<span class="opt-status">✕ Bạn chọn sai</span>`;
        } else {
          cls.push("is-dim");
        }
      }
      return `
        <button type="button" class="${cls.join(" ")}" data-qid="${q.id}" data-orig-key="${o.origKey}">
          <span class="opt-letter">${o.key}</span>
          <span class="opt-text">${esc(o.text)}</span>
          ${statusHtml}
        </button>
      `;
    }).join("");

    const wrongExplainHtml = isAnswered ? buildWrongExplainHtml(q, chosenOrig, chosenDisp, correctOrig) : "";
    const otherWrongsHtml = isAnswered ? buildOtherWrongsHtml(q, item.displayOptions, [correctOrig, chosenOrig]) : "";
    const explainHtml = isAnswered ? `
      ${wrongExplainHtml}
      <div class="explain-box ${q.auditStatus !== "MATCH" ? "is-warn" : ""} animate-fade-in">
        <div class="explain-head">
          ${isOk ? `✅ Chính xác! Đáp án đúng là ${correctDisp}.` : `💡 Đáp án đúng (${state.keyMode === "verified" ? "theo Luật & GT" : "theo File gốc"}): ${correctDisp}.`}
          ${q.auditStatus !== "MATCH" ? ` <span style="font-weight:500;color:var(--text-muted);font-size:0.8rem;">(File gốc: ${item.originalDisp || "?"} · Luật/GT: ${item.verifiedDisp})</span>` : ""}
        </div>
        <div class="explain-body">${esc(q.explanation)}</div>
        <div class="explain-cite">📖 Căn cứ: ${esc(q.citation)}</div>
        ${otherWrongsHtml}
      </div>
    ` : "";

    const navHtml = showNav ? `
      <div class="q-nav-row">
        <button type="button" class="btn-nav" id="btnPrevPractice" ${idx === 0 ? "disabled" : ""}>← Câu trước</button>
        <div style="display:flex;gap:8px;align-items:center;">
          ${isAnswered ? `<button type="button" class="btn-nav" data-clear-q="${q.id}">↺ Chọn lại</button>` : ""}
          <button type="button" class="btn-nav btn-nav-primary" id="btnNextPractice" ${idx >= total - 1 ? "disabled" : ""}>Câu tiếp →</button>
        </div>
      </div>
    ` : "";

    return `
      <div class="q-card-top">
        <div class="q-badges">
          <span class="q-num-pill">Câu ${idx + 1}</span>
          <span class="q-chap-pill">${esc(chapShort)} · ${esc(q.subtopic)}</span>
          ${q.qType === "case" ? `<span class="tag-badge tag-purple">Tình huống</span>` : ""}
          ${sourceTagsHtml(q)}
          ${isAnswered ? auditTagHtml(q.auditStatus) : ""}
        </div>
        <div class="q-top-right">
          <span class="q-pos">${idx + 1} / ${total}</span>
          <button type="button" class="bm-btn ${isBm ? "active" : ""}" data-bm="${q.id}">${isBm ? "★ Đã đánh dấu" : "☆ Đánh dấu"}</button>
        </div>
      </div>
      <p class="q-stem">${esc(q.stem)}</p>
      <div class="opts-stack">${optsHtml}</div>
      ${explainHtml}
      ${navHtml}
    `;
  }

  function wirePracticeCardEvents(container) {
    container.querySelectorAll(".opt-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qid = btn.dataset.qid;
        if (state.answers[qid]) return;
        state.answers[qid] = btn.dataset.origKey;
        saveState();
        updateHeaderBadges();
        renderSidebars();
        renderPracticeWorkspace();
      });
    });
    container.querySelectorAll("[data-bm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qid = btn.dataset.bm;
        if (state.bookmarks[qid]) delete state.bookmarks[qid];
        else state.bookmarks[qid] = true;
        saveState();
        updateHeaderBadges();
        renderSidebars();
        renderPracticeWorkspace();
      });
    });
    container.querySelectorAll("[data-clear-q]").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.answers[btn.dataset.clearQ];
        saveState();
        updateHeaderBadges();
        renderSidebars();
        renderPracticeWorkspace();
      });
    });
    const prev = container.querySelector("#btnPrevPractice");
    if (prev) prev.addEventListener("click", () => {
      if (state.currentIndex > 0) {
        state.currentIndex--;
        saveState();
        renderPracticeWorkspace();
      }
    });
    const next = container.querySelector("#btnNextPractice");
    if (next) next.addEventListener("click", () => {
      if (state.currentIndex < practiceItems.length - 1) {
        state.currentIndex++;
        saveState();
        renderPracticeWorkspace();
      }
    });
  }

  function renderPracticeWorkspace() {
    const singleEl = document.getElementById("practiceSingleContainer");
    const listEl = document.getElementById("practiceListContainer");
    const total = practiceItems.length;

    if (!total) {
      singleEl.classList.remove("hidden");
      listEl.classList.add("hidden");
      singleEl.innerHTML = `<div class="empty-state">Không có câu hỏi nào phù hợp với bộ lọc hiện tại.</div>`;
      renderPracticePalette();
      return;
    }

    if (state.displayMode === "single") {
      singleEl.classList.remove("hidden");
      listEl.classList.add("hidden");
      const idx = Math.min(state.currentIndex, total - 1);
      state.currentIndex = idx;
      singleEl.innerHTML = buildPracticeCardHtml(practiceItems[idx], idx, total, true);
      wirePracticeCardEvents(singleEl);
    } else {
      singleEl.classList.add("hidden");
      listEl.classList.remove("hidden");
      const shown = practiceItems.slice(0, state.listLimit);
      listEl.innerHTML = shown.map((it, idx) =>
        `<div class="card" id="pcard-${idx}">${buildPracticeCardHtml(it, idx, total, false)}</div>`
      ).join("") + (total > state.listLimit
        ? `<button type="button" class="load-more-btn" id="btnLoadMoreList">Hiển thị thêm (${total - state.listLimit} câu còn lại)</button>`
        : "");
      wirePracticeCardEvents(listEl);
      const moreBtn = listEl.querySelector("#btnLoadMoreList");
      if (moreBtn) moreBtn.addEventListener("click", () => {
        state.listLimit += 40;
        renderPracticeWorkspace();
      });
    }

    renderPracticePalette();
  }

  function renderPracticePalette() {
    const total = practiceItems.length;
    let ans = 0, ok = 0, bad = 0, bm = 0;
    practiceItems.forEach((it) => {
      const a = state.answers[it.raw.id];
      if (a) {
        ans++;
        if (isAnswerCorrect(it.raw, a)) ok++;
        else bad++;
      }
      if (state.bookmarks[it.raw.id]) bm++;
    });

    document.getElementById("paletteSummary").textContent = `${ans}/${total} đã làm`;
    document.getElementById("statCorrect").textContent = ok;
    document.getElementById("statWrong").textContent = bad;
    document.getElementById("statBookmarked").textContent = bm;
    document.getElementById("jumpInput").max = total || 1;
    document.getElementById("jumpInput").placeholder = total ? `Nhập số câu (1-${total})...` : "Không có câu";

    const pal = document.getElementById("questionPalette");
    pal.innerHTML = practiceItems.map((it, i) => {
      const cls = ["pal-btn"];
      if (i === state.currentIndex && state.displayMode === "single") cls.push("current");
      const a = state.answers[it.raw.id];
      if (a) cls.push(isAnswerCorrect(it.raw, a) ? "is-correct" : "is-wrong");
      if (state.bookmarks[it.raw.id]) cls.push("is-bookmarked");
      return `<button type="button" class="${cls.join(" ")}" data-pidx="${i}">${i + 1}</button>`;
    }).join("");

    pal.querySelectorAll(".pal-btn").forEach((b) => {
      b.addEventListener("click", () => {
        const i = parseInt(b.dataset.pidx, 10);
        jumpToPracticeIndex(i);
      });
    });
  }

  function jumpToPracticeIndex(idx) {
    if (idx < 0 || idx >= practiceItems.length) return;
    state.currentIndex = idx;
    if (state.displayMode === "list") {
      if (idx >= state.listLimit) state.listLimit = Math.ceil((idx + 1) / 40) * 40;
      renderPracticeWorkspace();
      const target = document.getElementById(`pcard-${idx}`);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      saveState();
      renderPracticeWorkspace();
    }
  }

  /* ================= TAB 2: EXAM ================= */
  function renderExamTab() {
    if (examState.active) {
      document.getElementById("examSetupView").classList.add("hidden");
      document.getElementById("examActiveWorkspace").classList.remove("hidden");
      renderActiveExam();
      return;
    }
    document.getElementById("examSetupView").classList.remove("hidden");
    document.getElementById("examActiveWorkspace").classList.add("hidden");

    // 4 Official Exams
    const offGrid = document.getElementById("officialExamsGrid");
    offGrid.innerHTML = DATA.exams.map((ex) => {
      const flagged = ex.questions.filter((q) => q.auditStatus !== "MATCH").length;
      return `
        <div class="official-card">
          <div>
            <span class="tag-badge tag-blue">Đề gốc 40 câu • 60 phút</span>
            <h3>${esc(ex.title)}</h3>
            <p class="official-sub">${esc(ex.subtitle)}</p>
            ${flagged ? `<div style="margin-top:8px;"><span class="tag-badge tag-amber">⚠ Lưu ý/Lệch: ${flagged} câu</span></div>` : ""}
          </div>
          <button type="button" class="btn-nav btn-nav-primary" style="width:100%;" data-exam-code="${ex.code}">⏱️ Bắt đầu thi thử</button>
        </div>
      `;
    }).join("");
    offGrid.querySelectorAll("[data-exam-code]").forEach((b) => {
      b.addEventListener("click", () => {
        const ex = DATA.exams.find((e) => e.code === b.dataset.examCode);
        if (!ex) return;
        startExam({
          title: ex.title,
          rawItems: ex.questions,
          durationMinutes: ex.durationMinutes || 60,
          shuffleQ: false,
          shuffleOpts: false,
        });
      });
    });

    // Random Exam Chapter Checkboxes
    const srcMeta = SOURCES.find((s) => s.id === state.activeSource) || SOURCES[0];
    const pool = getSourcePool();
    document.getElementById("examSetupTitle").textContent = `Tạo Đề Thi Thử Ngẫu Nhiên — ${srcMeta.name} (${pool.length} câu)`;

    const chapWrap = document.getElementById("examChapterCheckboxes");
    chapWrap.innerHTML = DATA.chapters.map((c) => {
      const cnt = pool.filter((q) => q.chapter === c.id).length;
      if (!cnt) return "";
      return `
        <label class="exam-chap-lbl">
          <span><input type="checkbox" class="exam-chap-cb" value="${c.id}" checked /> <span>${esc(CHAP_SHORT[c.id] || c.title)}</span></span>
          <span class="q-chap-pill">${cnt} câu</span>
        </label>
      `;
    }).join("");
  }

  function startExam({ title, rawItems, durationMinutes, shuffleQ, shuffleOpts }) {
    stopExamTimer();
    const ordered = shuffleQ ? shuffleArray(rawItems) : rawItems.slice();
    examState = {
      active: true,
      submitted: false,
      title,
      onlyWrongAfterSubmit: false,
      remainingSeconds: Math.max(60, durationMinutes * 60),
      timerId: null,
      items: ordered.map((q) => {
        const displayOptions = getDisplayOptions(q, shuffleOpts, false);
        return {
          raw: q,
          displayOptions,
          verifiedDisp: mapOrigToDisp(displayOptions, q.verifiedAnswer),
          originalDisp: q.originalAnswer ? mapOrigToDisp(displayOptions, q.originalAnswer) : "",
          selectedOrig: null,
          flagged: false,
        };
      }),
    };
    document.getElementById("examSetupView").classList.add("hidden");
    document.getElementById("examActiveWorkspace").classList.remove("hidden");
    renderExamTimer();
    examState.timerId = setInterval(() => {
      if (!examState.active || examState.submitted) return;
      examState.remainingSeconds -= 1;
      renderExamTimer();
      if (examState.remainingSeconds <= 0) submitExam();
    }, 1000);
    renderActiveExam();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function stopExamTimer() {
    if (examState.timerId) {
      clearInterval(examState.timerId);
      examState.timerId = null;
    }
  }

  function renderExamTimer() {
    const s = Math.max(0, examState.remainingSeconds);
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    document.getElementById("examTimerDisplay").textContent = `${mm}:${ss}`;
  }

  function renderActiveExam() {
    const total = examState.items.length;
    const answered = examState.items.filter((x) => x.selectedOrig !== null).length;
    document.getElementById("examActiveTitle").textContent = examState.submitted ? "Đã nộp bài" : "Thời gian còn lại";
    document.getElementById("examAnsweredCount").textContent = `${answered} / ${total}`;
    document.getElementById("btnSubmitExam").classList.toggle("hidden", examState.submitted);

    const banner = document.getElementById("examResultBanner");
    if (examState.submitted) {
      let ok = 0;
      const wrongRaw = [];
      examState.items.forEach((it) => {
        if (it.selectedOrig === getActiveCorrectOrigKey(it.raw)) ok++;
        else wrongRaw.push(it.raw);
      });
      const score = ((ok / total) * 10).toFixed(2);
      banner.classList.remove("hidden");
      banner.innerHTML = `
        <div>
          <h2 class="scope-title">Kết quả: ${esc(examState.title)}</h2>
          <p class="scope-desc">Đúng <strong>${ok}/${total}</strong> câu • Sai/bỏ trống <strong>${total - ok}</strong> • Chấm theo: <strong>${state.keyMode === "verified" ? "Luật & Giáo trình" : "File gốc"}</strong></p>
          <div style="margin-top:8px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
            <label class="toggle-item" style="font-size:0.78rem;"><input type="checkbox" id="chkExamOnlyWrong" ${examState.onlyWrongAfterSubmit ? "checked" : ""} /> Chỉ hiện câu sai / bỏ trống</label>
            ${wrongRaw.length ? `<button type="button" class="btn-amber-solid" id="btnRetryWrongExam">🔁 Làm lại ${wrongRaw.length} câu sai</button>` : ""}
          </div>
        </div>
        <div class="score-big">${score} / 10</div>
      `;
      banner.querySelector("#chkExamOnlyWrong").addEventListener("change", (e) => {
        examState.onlyWrongAfterSubmit = e.target.checked;
        renderActiveExam();
      });
      const rb = banner.querySelector("#btnRetryWrongExam");
      if (rb) rb.addEventListener("click", () => {
        startCustomPracticeSubset(`Câu sai — ${examState.title}`, wrongRaw.map((q) => q.canonicalId || q.id));
      });
    } else {
      banner.classList.add("hidden");
    }

    const listEl = document.getElementById("examQuestionsList");
    const visible = examState.items
      .map((it, idx) => ({ it, idx }))
      .filter(({ it }) => !examState.submitted || !examState.onlyWrongAfterSubmit || it.selectedOrig !== getActiveCorrectOrigKey(it.raw));

    listEl.innerHTML = visible.map(({ it, idx }) => {
      const q = it.raw;
      const correctOrig = getActiveCorrectOrigKey(q);
      const correctDisp = mapOrigToDisp(it.displayOptions, correctOrig);
      return `
        <div class="card" id="ecard-${idx}">
          <div class="q-card-top">
            <div class="q-badges">
              <span class="q-num-pill">Câu ${idx + 1}</span>
              <span class="q-chap-pill">${esc(CHAP_SHORT[q.chapter] || q.chapter)}</span>
              ${examState.submitted ? auditTagHtml(q.auditStatus) : ""}
            </div>
            <button type="button" class="bm-btn ${it.flagged ? "active" : ""}" data-eflag="${idx}">${it.flagged ? "🚩 Đã gắn cờ" : "🏳️ Gắn cờ"}</button>
          </div>
          ${q.sourceTypo ? `<p class="q-typo-note">ℹ️ ${esc(q.sourceTypo)}</p>` : ""}
          <p class="q-stem">${esc(q.stem)}</p>
          <div class="opts-stack">
            ${it.displayOptions.map((o) => {
              const cls = ["opt-btn"];
              let st = "";
              if (examState.submitted) {
                cls.push("locked");
                if (o.origKey === correctOrig) { cls.push("is-correct"); st = `<span class="opt-status">✓ Đáp án đúng</span>`; }
                else if (o.origKey === it.selectedOrig) { cls.push("is-wrong"); st = `<span class="opt-status">✕ Bạn chọn sai</span>`; }
                else cls.push("is-dim");
              } else if (o.origKey === it.selectedOrig) {
                cls.push("selected");
              }
              return `
                <button type="button" class="${cls.join(" ")}" data-eidx="${idx}" data-orig-key="${o.origKey}">
                  <span class="opt-letter">${o.key}</span>
                  <span class="opt-text">${esc(o.text)}</span>
                  ${st}
                </button>
              `;
            }).join("")}
          </div>
          ${examState.submitted ? (() => {
            const chosenDisp = it.selectedOrig ? mapOrigToDisp(it.displayOptions, it.selectedOrig) : null;
            return `
              ${buildWrongExplainHtml(q, it.selectedOrig, chosenDisp, correctOrig)}
              <div class="explain-box ${q.auditStatus !== "MATCH" ? "is-warn" : ""}">
                <div class="explain-head">💡 Đáp án đúng: ${correctDisp}</div>
                <div class="explain-body">${esc(q.explanation)}</div>
                <div class="explain-cite">📖 Căn cứ: ${esc(q.citation)}</div>
                ${buildOtherWrongsHtml(q, it.displayOptions, [correctOrig, it.selectedOrig])}
              </div>
            `;
          })() : ""}
        </div>
      `;
    }).join("");

    listEl.querySelectorAll(".opt-btn").forEach((b) => {
      b.addEventListener("click", () => {
        if (examState.submitted) return;
        const i = parseInt(b.dataset.eidx, 10);
        examState.items[i].selectedOrig = b.dataset.origKey;
        renderActiveExam();
      });
    });
    listEl.querySelectorAll("[data-eflag]").forEach((b) => {
      b.addEventListener("click", () => {
        const i = parseInt(b.dataset.eflag, 10);
        examState.items[i].flagged = !examState.items[i].flagged;
        renderActiveExam();
      });
    });

    const pal = document.getElementById("examPalette");
    pal.innerHTML = examState.items.map((it, i) => {
      const cls = ["pal-btn"];
      if (examState.submitted) cls.push(it.selectedOrig === getActiveCorrectOrigKey(it.raw) ? "is-correct" : "is-wrong");
      else if (it.selectedOrig) cls.push("is-answered");
      if (it.flagged) cls.push("is-bookmarked");
      return `<button type="button" class="${cls.join(" ")}" data-ejump="${i}">${i + 1}</button>`;
    }).join("");
    pal.querySelectorAll("[data-ejump]").forEach((b) => {
      b.addEventListener("click", () => {
        const el = document.getElementById(`ecard-${b.dataset.ejump}`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
  }

  function submitExam() {
    if (!examState.active || examState.submitted) return;
    stopExamTimer();
    examState.submitted = true;
    examState.onlyWrongAfterSubmit = false;
    examState.items.forEach((it) => {
      if (it.selectedOrig !== null) {
        const cid = it.raw.canonicalId || it.raw.id;
        state.answers[cid] = it.selectedOrig;
      }
    });
    saveState();
    updateHeaderBadges();
    renderSidebars();
    renderActiveExam();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ================= TAB 3: LOOKUP ================= */
  function initLookupFilters() {
    const selLookup = document.getElementById("lookupChapterFilter");
    const selAudit = document.getElementById("auditChapterFilter");
    selLookup.innerHTML = `<option value="all">Tất cả chương (${DATA.questions.length} câu)</option>` +
      DATA.chapters.map((c) => `<option value="${c.id}">${esc(CHAP_SHORT[c.id] || c.title)}</option>`).join("");
    selAudit.innerHTML = `<option value="all">Tất cả chương</option>` +
      DATA.chapters.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join("");
  }

  function renderLookupList() {
    const qRaw = (document.getElementById("lookupSearchInput").value || "").trim();
    const qNorm = normalizeVi(qRaw);
    document.getElementById("btnClearSearch").classList.toggle("hidden", !qRaw);

    const chap = document.getElementById("lookupChapterFilter").value;
    const pool = getSourcePool();
    const matched = pool.filter((q) => {
      if (chap !== "all" && q.chapter !== chap) return false;
      if (qNorm) {
        const hay = normalizeVi([q.stem, q.citation, q.explanation, ...q.options.map((o) => o.text), ...(q.sourceLabels || [])].join(" "));
        if (!hay.includes(qNorm)) return false;
      }
      return true;
    });

    const toggleBtn = document.getElementById("btnLookupToggleAns");
    toggleBtn.textContent = state.lookupShowAns ? "👁️ Đang hiện đáp án đúng" : "🙈 Đang ẩn đáp án đúng";

    document.getElementById("lookupResultCount").textContent =
      `Tìm thấy ${matched.length} câu hỏi${matched.length > 60 ? " (hiển thị 60 kết quả đầu — nhập thêm từ khóa để thu hẹp)" : ""}.`;

    const el = document.getElementById("lookupListContainer");
    if (!matched.length) {
      el.innerHTML = `<div class="card empty-state">Không tìm thấy câu hỏi nào khớp từ khóa.</div>`;
      return;
    }

    el.innerHTML = matched.slice(0, 60).map((q) => {
      const ansKey = getActiveCorrectOrigKey(q);
      const isBm = !!state.bookmarks[q.id];
      return `
        <div class="card">
          <div class="q-card-top">
            <div class="q-badges">
              <span class="q-chap-pill">${esc(CHAP_SHORT[q.chapter] || q.chapter)} · ${esc(q.subtopic)}</span>
              ${sourceTagsHtml(q)}
              ${auditTagHtml(q.auditStatus)}
            </div>
            <button type="button" class="bm-btn ${isBm ? "active" : ""}" data-lbm="${q.id}">${isBm ? "★ Đã đánh dấu" : "☆ Đánh dấu"}</button>
          </div>
          <p class="q-stem" style="font-size:0.98rem;margin-bottom:12px;">${esc(q.stem)}</p>
          <div class="opts-stack">
            ${q.options.map((o) => {
              const ok = state.lookupShowAns && o.key === ansKey;
              return `<div class="opt-btn locked ${ok ? "is-correct" : ""}" style="cursor:default;padding:9px 12px;">
                <span class="opt-letter">${o.key}</span>
                <span class="opt-text">${esc(o.text)}</span>
                ${ok ? `<span class="opt-status">✓ Đúng</span>` : ""}
              </div>`;
            }).join("")}
          </div>
          ${state.lookupShowAns ? `
            <div class="explain-box ${q.auditStatus !== "MATCH" ? "is-warn" : ""}">
              <div class="explain-body">${esc(q.explanation)}</div>
              <div class="explain-cite">📖 ${esc(q.citation)}</div>
            </div>
          ` : ""}
        </div>
      `;
    }).join("");

    el.querySelectorAll("[data-lbm]").forEach((b) => {
      b.addEventListener("click", () => {
        const id = b.dataset.lbm;
        if (state.bookmarks[id]) delete state.bookmarks[id];
        else state.bookmarks[id] = true;
        saveState();
        updateHeaderBadges();
        renderSidebars();
        renderLookupList();
      });
    });
  }

  /* ================= TAB 4: REVIEW ================= */
  function getReviewIds() {
    return DATA.questions.filter((q) => {
      const a = state.answers[q.id];
      const isWrong = !!a && !isAnswerCorrect(q, a);
      const isBm = !!state.bookmarks[q.id];
      if (state.reviewFilter === "wrong") return isWrong;
      if (state.reviewFilter === "bookmark") return isBm;
      return isWrong || isBm;
    }).map((q) => q.id);
  }

  function renderReviewList() {
    ["All", "Wrong", "Bookmark"].forEach((k) => {
      const btn = document.getElementById(`btnRev${k}`);
      btn.classList.toggle("active", state.reviewFilter === btn.dataset.filter);
    });
    const ids = getReviewIds();
    const el = document.getElementById("reviewListContainer");
    if (!ids.length) {
      el.innerHTML = `<div class="card empty-state">Chưa có câu hỏi nào trong mục này. Hãy làm bài ở tab <strong>Ôn tập</strong> hoặc gắn sao ⭐ các câu cần nhớ!</div>`;
      return;
    }
    el.innerHTML = ids.slice(0, 60).map((id) => {
      const q = qById.get(id);
      const ansKey = getActiveCorrectOrigKey(q);
      const chosen = state.answers[q.id];
      return `
        <div class="card">
          <div class="q-card-top">
            <div class="q-badges">
              <span class="q-chap-pill">${esc(CHAP_SHORT[q.chapter] || q.chapter)} · ${esc(q.subtopic)}</span>
              ${chosen && !isAnswerCorrect(q, chosen) ? `<span class="tag-badge tag-rose">Bạn chọn sai (${chosen})</span>` : ""}
              ${state.bookmarks[id] ? `<span class="tag-badge tag-amber">★ Đã đánh dấu</span>` : ""}
              ${sourceTagsHtml(q)}
            </div>
            <button type="button" class="bm-btn ${state.bookmarks[id] ? "active" : ""}" data-rbm="${id}">${state.bookmarks[id] ? "★ Bỏ dấu" : "☆ Đánh dấu"}</button>
          </div>
          <p class="q-stem" style="font-size:0.98rem;margin-bottom:10px;">${esc(q.stem)}</p>
          <div class="opts-stack">
            ${q.options.map((o) => {
              const cls = ["opt-btn", "locked"];
              if (o.key === ansKey) cls.push("is-correct");
              else if (o.key === chosen) cls.push("is-wrong");
              return `<div class="${cls.join(" ")}" style="cursor:default;padding:9px 12px;">
                <span class="opt-letter">${o.key}</span>
                <span class="opt-text">${esc(o.text)}</span>
              </div>`;
            }).join("")}
          </div>
          ${chosen && !isAnswerCorrect(q, chosen) ? buildWrongExplainHtml(q, chosen, chosen, ansKey) : ""}
          <div class="explain-box ${q.auditStatus !== "MATCH" ? "is-warn" : ""}">
            <div class="explain-body">${esc(q.explanation)}</div>
            <div class="explain-cite">📖 ${esc(q.citation)}</div>
          </div>
        </div>
      `;
    }).join("");
    el.querySelectorAll("[data-rbm]").forEach((b) => {
      b.addEventListener("click", () => {
        const id = b.dataset.rbm;
        if (state.bookmarks[id]) delete state.bookmarks[id];
        else state.bookmarks[id] = true;
        saveState();
        updateHeaderBadges();
        renderSidebars();
        renderReviewList();
      });
    });
  }

  /* ================= TAB 5: AUDIT ================= */
  function getFilteredFlagged() {
    const src = document.getElementById("auditSourceFilter").value;
    const st = document.getElementById("auditStatusFilter").value;
    const ch = document.getElementById("auditChapterFilter").value;
    return DATA.questions.filter((q) => {
      if (q.auditStatus === "MATCH") return false;
      if (src === "exam" && !q.isExam) return false;
      if (src === "bank450" && !q.is450) return false;
      if (src === "web_ute" && !q.isWebUteNew) return false;
      if (src === "gemini_lms" && !q.isGeminiNew) return false;
      if (st !== "all" && q.auditStatus !== st) return false;
      if (ch !== "all" && q.chapter !== ch) return false;
      return true;
    });
  }

  function renderAuditList() {
    const all = DATA.questions.filter((q) => q.auditStatus !== "MATCH");
    document.getElementById("auditStatsGrid").innerHTML = `
      <div class="audit-stat-box"><div class="audit-stat-val">${all.length}</div><div class="audit-stat-lbl">Tổng câu cần lưu ý</div></div>
      <div class="audit-stat-box"><div class="audit-stat-val" style="color:var(--rose-600);">${all.filter((q) => q.auditStatus === "MISMATCH").length}</div><div class="audit-stat-lbl">Sai đáp án gốc</div></div>
      <div class="audit-stat-box"><div class="audit-stat-val" style="color:var(--amber-600);">${all.filter((q) => q.auditStatus === "OUTDATED_LAW").length}</div><div class="audit-stat-lbl">Luật cũ đã sửa</div></div>
      <div class="audit-stat-box"><div class="audit-stat-val" style="color:var(--purple-600);">${all.filter((q) => q.auditStatus === "AMBIGUOUS").length}</div><div class="audit-stat-lbl">Tranh cãi / Nhiều ĐA</div></div>
      <div class="audit-stat-box"><div class="audit-stat-val" style="color:var(--blue-600);">${all.filter((q) => q.isExam).length}</div><div class="audit-stat-lbl">Thuộc Đề thi 01-05</div></div>
    `;
    const items = getFilteredFlagged();
    const el = document.getElementById("auditList");
    if (!items.length) {
      el.innerHTML = `<div class="card empty-state">Không có câu sai lệch nào khớp bộ lọc.</div>`;
      return;
    }
    el.innerHTML = items.map((q) => {
      const m = new Map(q.options.map((o) => [o.key, o.text]));
      const changed = q.originalAnswer && q.originalAnswer !== q.verifiedAnswer;
      const ansBlock = changed
        ? `<div class="audit-compare">
            <div class="ans-box ans-box-orig"><strong>Đáp án gốc trong file:</strong><br/>${esc(q.originalAnswer)}. ${esc(m.get(q.originalAnswer) || "")}</div>
            <div class="ans-box ans-box-ver"><strong>Đáp án đúng theo Luật/Giáo trình:</strong><br/>${esc(q.verifiedAnswer)}. ${esc(m.get(q.verifiedAnswer) || "")}</div>
          </div>`
        : `<div class="ans-box ans-box-ver" style="margin-bottom:10px;"><strong>Đáp án giữ nguyên để khoanh:</strong> ${esc(q.verifiedAnswer)}. ${esc(m.get(q.verifiedAnswer) || "")}</div>`;
      return `
        <div class="card">
          <div class="q-card-top">
            <div class="q-badges">
              ${auditTagHtml(q.auditStatus)}
              ${sourceTagsHtml(q)}
              <span class="q-chap-pill">${esc(CHAP_SHORT[q.chapter] || q.chapter)} · ${esc(q.subtopic)}</span>
            </div>
          </div>
          <p class="q-stem" style="font-size:0.98rem;margin-bottom:8px;">${esc(q.stem)}</p>
          ${ansBlock}
          <div class="explain-body" style="font-size:0.88rem;">${esc(q.explanation)}</div>
          <div class="explain-cite">📖 Căn cứ: ${esc(q.citation)}</div>
        </div>
      `;
    }).join("");
  }

  function startCustomPracticeSubset(title, ids) {
    if (!ids.length) return;
    state.customSubset = { title, ids };
    state.currentIndex = 0;
    state.displayMode = "single";
    rebuildPracticeItems(true);
    switchTab("practice");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function refreshAll() {
    updateHeaderBadges();
    renderSidebars();
    switchTab(state.activeTab);
  }

  /* ================= EVENTS ================= */
  function bindEvents() {
    document.getElementById("brandHome").addEventListener("click", () => switchTab("practice"));
    document.getElementById("btnMobMenu").addEventListener("click", openDrawer);
    document.getElementById("btnCloseDrawer").addEventListener("click", closeDrawer);
    document.getElementById("mobileSidebarBackdrop").addEventListener("click", closeDrawer);

    document.querySelectorAll("[data-tab]").forEach((b) => {
      b.addEventListener("click", () => switchTab(b.dataset.tab));
    });

    document.getElementById("btnThemeToggle").addEventListener("click", () => {
      state.darkMode = !state.darkMode;
      applyTheme();
      saveState();
    });

    const setKeyMode = (mode) => {
      state.keyMode = mode;
      saveState();
      refreshAll();
    };
    document.getElementById("btnKeyVerified").addEventListener("click", () => setKeyMode("verified"));
    document.getElementById("btnKeyOriginal").addEventListener("click", () => setKeyMode("original"));

    // Practice controls
    document.getElementById("btnModeSingle").addEventListener("click", () => {
      state.displayMode = "single";
      saveState();
      renderPracticeTab();
    });
    document.getElementById("btnModeList").addEventListener("click", () => {
      state.displayMode = "list";
      saveState();
      renderPracticeTab();
    });
    document.getElementById("btnShufflePractice").addEventListener("click", () => {
      state.shuffleQ = !state.shuffleQ;
      rebuildPracticeItems(true);
      renderPracticeTab();
    });
    document.getElementById("btnShuffleOpts").addEventListener("click", () => {
      state.shuffleOpts = !state.shuffleOpts;
      shuffledOptsCache.clear();
      rebuildPracticeItems(false);
      renderPracticeTab();
    });
    document.getElementById("btnResetChapter").addEventListener("click", () => {
      const ids = practiceItems.map((it) => it.raw.id);
      if (!ids.length) return;
      if (!confirm(`Xóa kết quả đã chọn của ${ids.length} câu trong phần này để làm lại từ đầu?`)) return;
      ids.forEach((id) => delete state.answers[id]);
      state.currentIndex = 0;
      saveState();
      refreshAll();
    });
    document.getElementById("btnExitSubset").addEventListener("click", () => {
      state.customSubset = null;
      rebuildPracticeItems(true);
      renderPracticeTab();
    });
    document.getElementById("btnJumpGo").addEventListener("click", () => {
      const v = parseInt(document.getElementById("jumpInput").value, 10);
      if (!isNaN(v)) jumpToPracticeIndex(v - 1);
    });
    document.getElementById("jumpInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const v = parseInt(e.target.value, 10);
        if (!isNaN(v)) jumpToPracticeIndex(v - 1);
      }
    });

    // Exam controls
    document.getElementById("btnToggleAllExamChapters").addEventListener("click", () => {
      const cbs = [...document.querySelectorAll(".exam-chap-cb")];
      const allChecked = cbs.every((c) => c.checked);
      cbs.forEach((c) => (c.checked = !allChecked));
    });
    document.getElementById("btnStartRandomExam").addEventListener("click", () => {
      const chaps = new Set([...document.querySelectorAll(".exam-chap-cb:checked")].map((c) => c.value));
      let pool = getSourcePool().filter((q) => chaps.has(q.chapter));
      if (!pool.length) return alert("Vui lòng chọn ít nhất 1 chương có câu hỏi!");
      const countVal = document.getElementById("examCountSelect").value;
      const mins = parseInt(document.getElementById("examTimeSelect").value, 10) || 60;
      const shufQ = document.getElementById("examShuffleQ").checked;
      const shufO = document.getElementById("examShuffleOpts").checked;
      if (shufQ) pool = shuffleArray(pool);
      if (countVal !== "all") pool = pool.slice(0, parseInt(countVal, 10));
      startExam({
        title: `Đề thi ngẫu nhiên (${pool.length} câu)`,
        rawItems: pool,
        durationMinutes: mins,
        shuffleQ: false,
        shuffleOpts: shufO,
      });
    });
    document.getElementById("btnSubmitExam").addEventListener("click", submitExam);
    document.getElementById("btnCancelExam").addEventListener("click", () => {
      if (!examState.submitted && !confirm("Hủy bài thi đang làm và quay lại chọn đề?")) return;
      stopExamTimer();
      examState.active = false;
      renderExamTab();
    });

    // Lookup controls
    document.getElementById("lookupSearchInput").addEventListener("input", renderLookupList);
    document.getElementById("btnClearSearch").addEventListener("click", () => {
      document.getElementById("lookupSearchInput").value = "";
      renderLookupList();
    });
    document.getElementById("lookupChapterFilter").addEventListener("change", renderLookupList);
    document.getElementById("btnLookupToggleAns").addEventListener("click", () => {
      state.lookupShowAns = !state.lookupShowAns;
      renderLookupList();
    });

    // Review controls
    ["btnRevAll", "btnRevWrong", "btnRevBookmark"].forEach((id) => {
      document.getElementById(id).addEventListener("click", (e) => {
        state.reviewFilter = e.currentTarget.dataset.filter;
        renderReviewList();
      });
    });
    document.getElementById("btnPracticeReviewSubset").addEventListener("click", () => {
      const ids = getReviewIds();
      if (!ids.length) return alert("Chưa có câu hỏi nào trong mục này!");
      startCustomPracticeSubset("Câu sai / Đã đánh dấu", ids);
    });

    // Audit controls
    ["auditSourceFilter", "auditStatusFilter", "auditChapterFilter"].forEach((id) => {
      document.getElementById(id).addEventListener("change", renderAuditList);
    });
    document.getElementById("btnQuizFlagged").addEventListener("click", () => {
      const ids = getFilteredFlagged().map((q) => q.id);
      if (!ids.length) return;
      startCustomPracticeSubset("Các câu sai lệch đáp án", ids);
    });

    // Keyboard shortcuts in Practice Single Mode
    document.addEventListener("keydown", (e) => {
      if (state.activeTab !== "practice" || state.displayMode !== "single" || !practiceItems.length) return;
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toUpperCase();
      const it = practiceItems[state.currentIndex];
      if (!it) return;
      const numMap = { "1": "A", "2": "B", "3": "C", "4": "D" };
      const dispKey = numMap[k] || (["A", "B", "C", "D"].includes(k) ? k : null);
      if (dispKey && !state.answers[it.raw.id]) {
        const opt = it.displayOptions.find((o) => o.key === dispKey);
        if (opt) {
          state.answers[it.raw.id] = opt.origKey;
          saveState();
          updateHeaderBadges();
          renderSidebars();
          renderPracticeWorkspace();
        }
      } else if (e.key === "ArrowLeft" && state.currentIndex > 0) {
        state.currentIndex--;
        saveState();
        renderPracticeWorkspace();
      } else if (e.key === "ArrowRight" && state.currentIndex < practiceItems.length - 1) {
        state.currentIndex++;
        saveState();
        renderPracticeWorkspace();
      } else if (k === "F") {
        if (state.bookmarks[it.raw.id]) delete state.bookmarks[it.raw.id];
        else state.bookmarks[it.raw.id] = true;
        saveState();
        updateHeaderBadges();
        renderSidebars();
        renderPracticeWorkspace();
      }
    });
  }

  function init() {
    loadState();
    applyTheme();
    initLookupFilters();
    const footerEl = document.getElementById("footerSummary");
    if (footerEl) {
      footerEl.textContent = `🎓 Ôn Thi Pháp Luật Đại Cương UTE — ${DATA.questions.length} câu đã đối chiếu Giáo trình 2023 & 6 văn bản luật`;
    }
    rebuildPracticeItems(false);
    bindEvents();
    refreshAll();
  }

  init();
})();
