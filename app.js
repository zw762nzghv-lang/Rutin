/* =============================================================
   Günlük Rutin Takipçisi — app.js
   Saf vanilla JS. Harici bağımlılık yok.

   BÖLÜMLER
   1) Yardımcılar (tarih, id)
   2) IndexedDB sarmalayıcı (basit key-value + gün kayıtları)
   3) Veri katmanı (ayarlar, rutin şablonu, gün kayıtları)
   4) Seri (streak) ve istatistik hesapları
   5) Tema
   6) Arayüz render (bloklar, ilerleme, seri, ısı haritası)
   7) Rutin düzenleme modalı
   8) Başlatma + Service Worker kaydı

   VERİ MODELİ (özet)
   - settings store (key-value):
       'routine' -> [{ id, time, name }, ...]   (düzenlenebilir şablon)
       'theme'   -> 'light' | 'dark'
   - days store (anahtar: 'YYYY-MM-DD'):
       { date, blocks:[{id,time,name}], checked:{ [id]: true } }
     Her gün, o günkü blokların bir "fotoğrafını" (snapshot) tutar.
     Böylece şablon sonradan değişse bile geçmiş günlerin oranı bozulmaz
     ve her gün temiz başlar (dünün işaretleri bugüne taşınmaz).
   ============================================================= */

(() => {
  "use strict";

  /* =========================================================
     1) YARDIMCILAR
     ========================================================= */

  // Yerel tarihe göre 'YYYY-MM-DD' anahtarı üretir (UTC kaymasız).
  function dateKey(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  // 'YYYY-MM-DD' -> Date (yerel gün başlangıcı)
  function keyToDate(key) {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  // Basit benzersiz id
  function uid() {
    return "b_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // Uzun, okunur tarih başlığı (ör. "Pazartesi, 27 Temmuz")
  function humanDate(d = new Date()) {
    try {
      return d.toLocaleDateString("tr-TR", { weekday: "long", day: "numeric", month: "long" });
    } catch {
      return dateKey(d);
    }
  }

  const START_OF_DAY_HOUR = 0; // gün, yerel gece yarısında döner

  /* =========================================================
     2) INDEXEDDB SARMALAYICI
     ========================================================= */
  const DB_NAME = "routine-tracker";
  const DB_VERSION = 1;
  const STORE_SETTINGS = "settings";
  const STORE_DAYS = "days";

  let _dbPromise = null;

  function openDB() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS); // key-value
        }
        if (!db.objectStoreNames.contains(STORE_DAYS)) {
          db.createObjectStore(STORE_DAYS, { keyPath: "date" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _dbPromise;
  }

  // Tek bir işlemi Promise'e sarar.
  function tx(storeName, mode, fn) {
    return openDB().then(
      (db) =>
        new Promise((resolve, reject) => {
          const t = db.transaction(storeName, mode);
          const store = t.objectStore(storeName);
          let result;
          Promise.resolve(fn(store)).then((r) => (result = r));
          t.oncomplete = () => resolve(result);
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        })
    );
  }

  function reqToPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // settings: get / set
  function settingGet(key) {
    return tx(STORE_SETTINGS, "readonly", (s) => reqToPromise(s.get(key)));
  }
  function settingSet(key, value) {
    return tx(STORE_SETTINGS, "readwrite", (s) => s.put(value, key));
  }

  // days: get / put / tümü
  function dayGet(key) {
    return tx(STORE_DAYS, "readonly", (s) => reqToPromise(s.get(key)));
  }
  function dayPut(record) {
    return tx(STORE_DAYS, "readwrite", (s) => s.put(record));
  }
  function daysAll() {
    return tx(STORE_DAYS, "readonly", (s) => reqToPromise(s.getAll()));
  }

  /* =========================================================
     3) VERİ KATMANI
     ========================================================= */

  // Uygulama ilk açıldığında yüklenecek varsayılan rutin.
  function defaultRoutine() {
    return [
      { id: uid(), time: "08:00", name: "Kalkış" },
      { id: uid(), time: "2 saat", name: "Claude Code çalışması" },
      { id: uid(), time: "3 saat", name: "Kitap okuma" },
      { id: uid(), time: "", name: "Kişisel bakım" },
      { id: uid(), time: "18:30–20:30", name: "Akşam dışarı çıkış" },
      { id: uid(), time: "23:00", name: "Yatış" },
    ];
  }

  // Rutin şablonunu getirir; yoksa varsayılanı kurar.
  async function getRoutine() {
    let routine = await settingGet("routine");
    if (!Array.isArray(routine) || routine.length === 0) {
      routine = defaultRoutine();
      await settingSet("routine", routine);
    }
    return routine;
  }

  function saveRoutine(routine) {
    return settingSet("routine", routine);
  }

  // Bugünün kaydını getirir; yoksa güncel şablondan oluşturur.
  // Kayıt varsa, şablon değişmişse bloklarını güncel şablona göre
  // eşitler ama mevcut işaret durumlarını korur.
  async function getTodayRecord() {
    const key = dateKey();
    const routine = await getRoutine();
    let rec = await dayGet(key);

    if (!rec) {
      // Yeni gün: temiz başla (dünün işaretleri taşınmaz).
      rec = { date: key, blocks: cloneBlocks(routine), checked: {} };
      await dayPut(rec);
      return rec;
    }

    // Bugünün blok listesini güncel şablonla senkron tut.
    const synced = syncBlocksWithRoutine(rec, routine);
    if (synced.changed) {
      rec.blocks = synced.blocks;
      rec.checked = synced.checked;
      await dayPut(rec);
    }
    return rec;
  }

  function cloneBlocks(blocks) {
    return blocks.map((b) => ({ id: b.id, time: b.time, name: b.name }));
  }

  // Bugünün kaydını yeni şablona göre eşitle (yalnızca bugün için çağrılır).
  function syncBlocksWithRoutine(rec, routine) {
    const newBlocks = cloneBlocks(routine);
    const newIds = new Set(newBlocks.map((b) => b.id));

    // İşaretleri yeni id kümesine göre süz.
    const newChecked = {};
    for (const id of Object.keys(rec.checked || {})) {
      if (newIds.has(id) && rec.checked[id]) newChecked[id] = true;
    }

    // Değişiklik var mı? (blok kimlik/sıra/metin veya işaret farkı)
    const oldSig = JSON.stringify(rec.blocks);
    const newSig = JSON.stringify(newBlocks);
    const checkedChanged =
      Object.keys(newChecked).length !== Object.keys(rec.checked || {}).length;

    return {
      changed: oldSig !== newSig || checkedChanged,
      blocks: newBlocks,
      checked: newChecked,
    };
  }

  // Bir bloğun işaretini değiştir (sadece bugünün kaydında).
  async function toggleBlock(blockId) {
    const key = dateKey();
    const rec = (await dayGet(key)) || {
      date: key,
      blocks: cloneBlocks(await getRoutine()),
      checked: {},
    };
    if (rec.checked[blockId]) delete rec.checked[blockId];
    else rec.checked[blockId] = true;
    await dayPut(rec);
    return rec;
  }

  // Bir gün kaydının tamamlanma oranı (0..1)
  function completion(rec) {
    if (!rec || !rec.blocks || rec.blocks.length === 0) return 0;
    let done = 0;
    for (const b of rec.blocks) if (rec.checked && rec.checked[b.id]) done++;
    return done / rec.blocks.length;
  }

  /* =========================================================
     4) SERİ (STREAK) VE İSTATİSTİK
     ========================================================= */
  const STREAK_THRESHOLD = 0.7; // günün en az %70'i

  // Tüm gün kayıtlarını tarih->oran haritasına çevirir.
  function ratioMap(records) {
    const map = new Map();
    for (const rec of records) map.set(rec.date, completion(rec));
    return map;
  }

  // Belirli bir günün "başarılı" (>= eşik) olup olmadığı.
  function qualifies(map, key) {
    return (map.get(key) || 0) >= STREAK_THRESHOLD;
  }

  // Güncel seri: bugünden geriye doğru ardışık başarılı günler.
  // Bugün henüz eşiği geçmediyse seriyi KIRMAZ; dünden geriye sayar
  // (gün hâlâ sürüyor). Bugün eşiği geçtiyse seriye dahil olur.
  function currentStreak(map) {
    let streak = 0;
    let cursor = keyToDate(dateKey());

    // Bugünü yalnızca başarılıysa dahil et.
    if (qualifies(map, dateKey())) {
      streak = 1;
      cursor.setDate(cursor.getDate() - 1);
    } else {
      // Bugünü atla, dünden başla.
      cursor.setDate(cursor.getDate() - 1);
    }

    // Geriye doğru ardışık başarılı günleri say.
    while (qualifies(map, dateKey(cursor))) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  }

  // En uzun seri: tüm geçmişteki en uzun ardışık başarılı gün dizisi.
  function longestStreak(map) {
    const keys = [...map.keys()].filter((k) => qualifies(map, k)).sort();
    let best = 0;
    let run = 0;
    let prev = null;
    for (const k of keys) {
      if (prev && isNextDay(prev, k)) run++;
      else run = 1;
      best = Math.max(best, run);
      prev = k;
    }
    return best;
  }

  // b, a'nın ertesi günü mü?
  function isNextDay(aKey, bKey) {
    const a = keyToDate(aKey);
    a.setDate(a.getDate() + 1);
    return dateKey(a) === bKey;
  }

  /* =========================================================
     5) TEMA
     ========================================================= */
  const themeMeta = document.getElementById("theme-color-meta");
  const themeGlyph = document.getElementById("theme-glyph");

  function applyTheme(theme) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    // Buton simgesi: karanlıkta güneş, aydınlıkta ay.
    if (themeGlyph) themeGlyph.textContent = t === "dark" ? "☀" : "☾";
    // Adres çubuğu rengini yüzeyle eşleştir.
    if (themeMeta) {
      const surface = getComputedStyle(document.documentElement)
        .getPropertyValue("--bg")
        .trim();
      if (surface) themeMeta.setAttribute("content", surface);
    }
  }

  async function initTheme() {
    let theme = await settingGet("theme");
    if (theme !== "light" && theme !== "dark") {
      // İlk açılış: sistem tercihini baz al.
      const prefersDark =
        window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      theme = prefersDark ? "dark" : "light";
    }
    applyTheme(theme);
    return theme;
  }

  async function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme");
    const next = current === "dark" ? "light" : "dark";
    applyTheme(next);
    await settingSet("theme", next);
  }

  /* =========================================================
     6) ARAYÜZ RENDER
     ========================================================= */
  const el = {
    todayLabel: document.getElementById("today-label"),
    progressCount: document.getElementById("progress-count"),
    progressPct: document.getElementById("progress-pct"),
    progressBar: document.getElementById("progress-bar"),
    progressFill: document.getElementById("progress-fill"),
    streakCurrent: document.getElementById("streak-current"),
    streakBest: document.getElementById("streak-best"),
    blocksList: document.getElementById("blocks-list"),
    blocksEmpty: document.getElementById("blocks-empty"),
    heatmap: document.getElementById("heatmap"),
  };

  // Tik işareti SVG'si (animasyon için stroke-dash kullanır).
  function checkSVG() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 12.5 L9.5 18 L20 6.5" /></svg>'
    );
  }

  // Bugünün bloklarını çiz.
  function renderBlocks(rec) {
    el.blocksList.innerHTML = "";
    const blocks = rec.blocks || [];
    el.blocksEmpty.hidden = blocks.length !== 0;

    for (const b of blocks) {
      const li = document.createElement("li");
      li.className = "block" + (rec.checked[b.id] ? " is-done" : "");
      li.dataset.id = b.id;

      const timeHtml = b.time
        ? `<span class="block__time">${escapeHtml(b.time)}</span>`
        : "";

      li.innerHTML =
        `<span class="block__check">${checkSVG()}</span>` +
        `<span class="block__body">` +
        `<span class="block__name">${escapeHtml(b.name)}</span>` +
        timeHtml +
        `</span>`;

      // Tüm satır dokunmatik hedef; tıklayınca işaret değişir.
      li.addEventListener("click", () => onToggle(li, b.id));
      el.blocksList.appendChild(li);
    }
  }

  // İlerleme çubuğu + sayaç.
  function renderProgress(rec) {
    const total = (rec.blocks || []).length;
    let done = 0;
    for (const b of rec.blocks || []) if (rec.checked[b.id]) done++;
    const pct = total ? Math.round((done / total) * 100) : 0;

    el.progressCount.textContent = `${done}/${total} tamamlandı`;
    el.progressPct.textContent = `%${pct}`;
    el.progressFill.style.width = pct + "%";
    el.progressBar.setAttribute("aria-valuenow", String(pct));
  }

  // Seri istatistikleri.
  function renderStreaks(records) {
    const map = ratioMap(records);
    el.streakCurrent.textContent = String(currentStreak(map));
    el.streakBest.textContent = String(longestStreak(map));
  }

  // Son 14 günün ısı haritası.
  function renderHeatmap(records) {
    const map = ratioMap(records);
    el.heatmap.innerHTML = "";
    const DAYS = 14;
    const today = keyToDate(dateKey());

    for (let i = DAYS - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const key = dateKey(d);
      const ratio = map.get(key) || 0;
      const isToday = key === dateKey();

      const cell = document.createElement("div");
      cell.className = "heat-cell" + (isToday ? " is-today" : "");
      if (ratio > 0) cell.classList.add("is-filled");
      cell.title = `${key} — %${Math.round(ratio * 100)}`;

      // Dolu katman: oranla artan opaklık (min 0.18 ki hafif doluluk görünsün).
      const fill = document.createElement("div");
      fill.className = "heat-cell__fill";
      fill.style.opacity = ratio > 0 ? String(0.18 + ratio * 0.82) : "0";

      const dayNum = document.createElement("span");
      dayNum.className = "heat-cell__day";
      dayNum.textContent = String(d.getDate());

      cell.appendChild(fill);
      cell.appendChild(dayNum);
      el.heatmap.appendChild(cell);
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Bir bloğa dokununca: anında UI güncelle, sonra kaydet ve istatistikleri tazele.
  async function onToggle(li, blockId) {
    // Küçük dokunma animasyonu.
    li.classList.add("tapped");
    setTimeout(() => li.classList.remove("tapped"), 180);

    const rec = await toggleBlock(blockId);
    li.classList.toggle("is-done", !!rec.checked[blockId]);
    renderProgress(rec);

    // Seri/ısı haritası bugünün oranından etkilenir; tazele.
    const all = await daysAll();
    renderStreaks(all);
    renderHeatmap(all);
  }

  // Tüm ekranı baştan çiz.
  async function renderAll() {
    const rec = await getTodayRecord();
    el.todayLabel.textContent = humanDate();
    renderBlocks(rec);
    renderProgress(rec);

    const all = await daysAll();
    renderStreaks(all);
    renderHeatmap(all);
  }

  /* =========================================================
     7) RUTİN DÜZENLEME MODALI
     ========================================================= */
  const modal = {
    root: document.getElementById("editor-modal"),
    scrim: document.getElementById("editor-scrim"),
    list: document.getElementById("editor-list"),
    add: document.getElementById("editor-add"),
    save: document.getElementById("editor-save"),
    cancel: document.getElementById("editor-cancel"),
    close: document.getElementById("editor-close"),
  };

  let draft = []; // düzenleme sırasındaki geçici blok listesi

  async function openEditor() {
    const routine = await getRoutine();
    draft = cloneBlocks(routine);
    renderEditor();
    modal.root.hidden = false;
  }

  function closeEditor() {
    modal.root.hidden = true;
  }

  function renderEditor() {
    modal.list.innerHTML = "";
    draft.forEach((b, idx) => {
      const row = document.createElement("li");
      row.className = "editor-row";
      row.innerHTML =
        `<input class="in-time" type="text" inputmode="text" placeholder="Saat" ` +
        `value="${escapeHtml(b.time)}" aria-label="Saat" />` +
        `<input class="in-name" type="text" placeholder="Blok adı" ` +
        `value="${escapeHtml(b.name)}" aria-label="Blok adı" />` +
        `<button class="editor-row__del" type="button" aria-label="Sil">✕</button>`;

      const [timeInput, nameInput] = row.querySelectorAll("input");
      timeInput.addEventListener("input", (e) => (draft[idx].time = e.target.value));
      nameInput.addEventListener("input", (e) => (draft[idx].name = e.target.value));
      row
        .querySelector(".editor-row__del")
        .addEventListener("click", () => {
          draft.splice(idx, 1);
          renderEditor();
        });

      modal.list.appendChild(row);
    });
  }

  function addDraftBlock() {
    draft.push({ id: uid(), time: "", name: "" });
    renderEditor();
    // Yeni eklenen satırın isim alanına odaklan.
    const inputs = modal.list.querySelectorAll(".in-name");
    if (inputs.length) inputs[inputs.length - 1].focus();
  }

  async function saveEditor() {
    // Boş isimli blokları at, metinleri kırp.
    const cleaned = draft
      .map((b) => ({ id: b.id, time: (b.time || "").trim(), name: (b.name || "").trim() }))
      .filter((b) => b.name.length > 0);

    await saveRoutine(cleaned);
    closeEditor();
    await renderAll(); // bugünün kaydı yeni şablona göre eşitlenir
  }

  /* =========================================================
     8) BAŞLATMA + SERVICE WORKER
     ========================================================= */
  function bindEvents() {
    document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
    document.getElementById("edit-routine").addEventListener("click", openEditor);
    modal.add.addEventListener("click", addDraftBlock);
    modal.save.addEventListener("click", saveEditor);
    modal.cancel.addEventListener("click", closeEditor);
    modal.close.addEventListener("click", closeEditor);
    modal.scrim.addEventListener("click", closeEditor);

    // Sekmeye geri dönünce gün değişmiş olabilir -> tazele.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) maybeRolloverAndRender();
    });
  }

  // Uygulama açıkken gece yarısı geçilirse günü otomatik döndürmek için
  // aktif tarih anahtarını takip et.
  let activeDayKey = dateKey();
  async function maybeRolloverAndRender() {
    const now = dateKey();
    if (now !== activeDayKey) {
      activeDayKey = now;
    }
    await renderAll();
  }

  // Gün dönümünü periyodik kontrol et (uygulama açık kaldığında).
  function startDayWatcher() {
    setInterval(() => {
      if (dateKey() !== activeDayKey) maybeRolloverAndRender();
    }, 60 * 1000); // dakikada bir yeterli
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    const register = () =>
      navigator.serviceWorker.register("sw.js").catch((err) => {
        console.warn("Service worker kaydı başarısız:", err);
      });
    // 'load' zaten geçtiyse hemen kaydet; değilse yükleme bitince kaydet.
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register);
  }

  async function init() {
    await initTheme();
    bindEvents();
    await renderAll();
    startDayWatcher();
    registerServiceWorker();
  }

  // DOM hazır olunca başlat.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
