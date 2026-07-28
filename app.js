/* =============================================================
   Günlük Rutin Takipçisi — app.js
   Saf vanilla JS. Harici bağımlılık yok.

   BÖLÜMLER
   1) Yardımcılar (tarih, saat, süre, id)
   2) IndexedDB sarmalayıcı (basit key-value + gün kayıtları)
   3) Veri katmanı (rutin blokları, hedefler, gün kayıtları, göç)
   4) Tema
   5) Arayüz render (rutin, hedefler, gün ilerlemesi)
   6) Düzenleme modalı (sekmeli: rutin / hedefler)
   7) Başlatma + Service Worker kaydı

   VERİ MODELİ (özet)
   - settings store (key-value):
       'routine'       -> [{ id, start, end, name }, ...]  saat aralıklı bloklar
                          start/end: 'HH:MM' | ''  (end boşsa tek an)
       'goals'         -> [{ id, name, unit, target }, ...] süre/adet hedefleri
                          unit: 'hour' | 'min' | 'count'
       'theme'         -> 'light' | 'dark'
       'schemaVersion' -> 2
   - days store (anahtar: 'YYYY-MM-DD'):
       { date,
         blocks:[{id,start,end,name}], checked:{ [id]: true },
         goals:[{id,name,unit,target}], progress:{ [id]: sayı } }
     Her gün, o günkü blok ve hedeflerin bir "fotoğrafını" (snapshot) tutar.
     Böylece şablon sonradan değişse bile geçmiş günler bozulmaz ve her gün
     temiz başlar (dünün işaretleri/ilerlemesi bugüne taşınmaz).

     Hedef ilerlemesi kanonik birimde tutulur: süre hedeflerinde DAKİKA,
     adet hedeflerinde ADET. 'hour' birimi yalnızca giriş/gösterim kolaylığı.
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

  // --- Saat yardımcıları ---------------------------------------------------

  // Geçerli 'HH:MM' mi? (input[type=time] bu biçimi üretir)
  function isTime(s) {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(s || "");
  }

  // 'HH:MM' -> gece yarısından beri geçen dakika
  function timeToMin(s) {
    const [h, m] = s.split(":").map(Number);
    return h * 60 + m;
  }

  // Şu an, gece yarısından beri geçen dakika
  function nowMin() {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  // Bir bloğun ekranda görünecek saat etiketi
  function blockTimeLabel(b) {
    if (isTime(b.start) && isTime(b.end)) return `${b.start} – ${b.end}`;
    if (isTime(b.start)) return b.start;
    return "";
  }

  // --- Süre yardımcıları ---------------------------------------------------

  // Dakikayı okunur yazıya çevirir: 135 -> "2sa 15dk"
  function formatMinutes(m) {
    const v = Math.max(0, Math.round(m));
    const h = Math.floor(v / 60);
    const mm = v % 60;
    if (h && mm) return `${h}sa ${mm}dk`;
    if (h) return `${h}sa`;
    return `${mm}dk`;
  }

  // Hedefin kanonik toplamı: süre hedeflerinde dakika, adet hedeflerinde adet.
  function goalTotal(g) {
    const t = Number(g.target) || 0;
    return g.unit === "hour" ? Math.round(t * 60) : Math.round(t);
  }

  // Bir dokunuşta eklenen/çıkarılan miktar.
  function goalStep(g) {
    return g.unit === "count" ? 1 : 15;
  }

  // Hedefin ilerleme/toplam etiketi ("45dk / 2sa" veya "3 / 5")
  function goalValueLabel(g, progress) {
    const total = goalTotal(g);
    if (g.unit === "count") return `${progress} / ${total}`;
    return `${formatMinutes(progress)} / ${formatMinutes(total)}`;
  }

  // Adım butonlarının etiketi ("+15dk" / "+1")
  function goalStepLabel(g, sign) {
    const s = goalStep(g);
    const prefix = sign > 0 ? "+" : "−";
    return g.unit === "count" ? `${prefix}${s}` : `${prefix}${s}dk`;
  }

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

  // days: get / put
  function dayGet(key) {
    return tx(STORE_DAYS, "readonly", (s) => reqToPromise(s.get(key)));
  }
  function dayPut(record) {
    return tx(STORE_DAYS, "readwrite", (s) => s.put(record));
  }

  /* =========================================================
     3) VERİ KATMANI
     ========================================================= */

  // İlk açılışta yüklenecek varsayılan saatli bloklar.
  function defaultRoutine() {
    return [
      { id: uid(), start: "08:00", end: "", name: "Kalkış" },
      { id: uid(), start: "", end: "", name: "Kişisel bakım" },
      { id: uid(), start: "18:30", end: "20:30", name: "Akşam dışarı çıkış" },
      { id: uid(), start: "23:00", end: "", name: "Yatış" },
    ];
  }

  // İlk açılışta yüklenecek varsayılan hedefler.
  function defaultGoals() {
    return [
      { id: uid(), name: "Kitap okuma", unit: "hour", target: 2 },
      { id: uid(), name: "Claude Code çalışması", unit: "hour", target: 3 },
    ];
  }

  /* --- Eski (v1) veriden göç ---------------------------------------------
     v1'de tek bir 'routine' listesi vardı ve saat alanı serbest metindi:
       "08:00", "18:30–20:30", "2 saat", "" ...
     Serbest metni ayrıştırıp saat olanları bloklara, süre olanları
     hedeflere dağıtıyoruz. Böylece mevcut kurulumlar veri kaybetmez.
     -------------------------------------------------------------------- */

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  // Eski serbest metin saat alanını sınıflandırır.
  function parseLegacyTime(raw) {
    const s = String(raw || "").trim();
    if (!s) return { kind: "block", start: "", end: "" };

    // Tüm tire çeşitlerini sadeleştir (– — - ...)
    const norm = s.replace(/[‐-―]/g, "-");

    // "18:30-20:30"
    let m = norm.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (m) {
      const start = `${pad2(m[1])}:${m[2]}`;
      const end = `${pad2(m[3])}:${m[4]}`;
      if (isTime(start) && isTime(end)) return { kind: "block", start, end };
    }

    // "08:00"
    m = norm.match(/^(\d{1,2}):(\d{2})$/);
    if (m) {
      const start = `${pad2(m[1])}:${m[2]}`;
      if (isTime(start)) return { kind: "block", start, end: "" };
    }

    // "2 saat", "1,5 sa"
    m = norm.match(/^(\d+(?:[.,]\d+)?)\s*(saat|sa)\b/i);
    if (m) return { kind: "goal", unit: "hour", target: Number(m[1].replace(",", ".")) };

    // "90 dakika", "45 dk"
    m = norm.match(/^(\d+)\s*(dakika|dk)\b/i);
    if (m) return { kind: "goal", unit: "min", target: Number(m[1]) };

    // Tanınmayan metin: saatsiz blok olarak kalsın (metin kaybolmasın diye
    // isim zaten korunuyor).
    return { kind: "block", start: "", end: "" };
  }

  // v1 -> v2 göçü. Yalnızca bir kez çalışır (schemaVersion ile işaretlenir).
  async function migrateIfNeeded() {
    const version = await settingGet("schemaVersion");
    if (Number(version) >= 2) return;

    const legacy = await settingGet("routine");
    const isLegacyShape =
      Array.isArray(legacy) && legacy.length > 0 && legacy[0] && "time" in legacy[0];

    if (isLegacyShape) {
      const blocks = [];
      const goals = [];
      for (const item of legacy) {
        const parsed = parseLegacyTime(item.time);
        if (parsed.kind === "goal") {
          goals.push({
            id: item.id || uid(),
            name: item.name || "",
            unit: parsed.unit,
            target: parsed.target,
          });
        } else {
          blocks.push({
            id: item.id || uid(),
            name: item.name || "",
            start: parsed.start,
            end: parsed.end,
          });
        }
      }
      await settingSet("routine", blocks);
      await settingSet("goals", goals);
    }

    await settingSet("schemaVersion", 2);
  }

  // --- Şablon okuma / yazma ---

  async function getRoutine() {
    let routine = await settingGet("routine");
    if (!Array.isArray(routine)) {
      routine = defaultRoutine();
      await settingSet("routine", routine);
    }
    return routine;
  }

  async function getGoals() {
    let goals = await settingGet("goals");
    if (!Array.isArray(goals)) {
      goals = defaultGoals();
      await settingSet("goals", goals);
    }
    return goals;
  }

  function saveRoutine(routine) {
    return settingSet("routine", routine);
  }
  function saveGoals(goals) {
    return settingSet("goals", goals);
  }

  function cloneBlocks(blocks) {
    return blocks.map((b) => ({
      id: b.id,
      start: b.start || "",
      end: b.end || "",
      name: b.name,
    }));
  }

  function cloneGoals(goals) {
    return goals.map((g) => ({
      id: g.id,
      name: g.name,
      unit: g.unit,
      target: g.target,
    }));
  }

  // Blokları başlangıç saatine göre sırala; saatsizler sona.
  // (Array.sort kararlı olduğu için saatsizlerin kendi sırası korunur.)
  function sortBlocks(blocks) {
    return blocks.slice().sort((a, b) => {
      const av = isTime(a.start) ? timeToMin(a.start) : Infinity;
      const bv = isTime(b.start) ? timeToMin(b.start) : Infinity;
      return av - bv;
    });
  }

  // Bugünün kaydını getirir; yoksa güncel şablondan oluşturur.
  // Kayıt varsa blok ve hedeflerini güncel şablona eşitler; mevcut
  // işaret ve ilerlemeleri (hâlâ var olanlar için) korur.
  async function getTodayRecord() {
    const key = dateKey();
    const [routine, goals] = await Promise.all([getRoutine(), getGoals()]);
    let rec = await dayGet(key);

    if (!rec) {
      // Yeni gün: temiz başla (dünün işaretleri/ilerlemesi taşınmaz).
      rec = {
        date: key,
        blocks: cloneBlocks(routine),
        checked: {},
        goals: cloneGoals(goals),
        progress: {},
      };
      await dayPut(rec);
      return rec;
    }

    // Eski kayıtlarda eksik olabilecek alanları tamamla.
    rec.blocks = Array.isArray(rec.blocks) ? rec.blocks : [];
    rec.checked = rec.checked || {};
    rec.goals = Array.isArray(rec.goals) ? rec.goals : [];
    rec.progress = rec.progress || {};

    const newBlocks = cloneBlocks(routine);
    const newGoals = cloneGoals(goals);
    const blockIds = new Set(newBlocks.map((b) => b.id));
    const goalIds = new Set(newGoals.map((g) => g.id));

    // İşaretleri ve ilerlemeleri hâlâ var olan kimliklere göre süz.
    const checked = {};
    for (const id of Object.keys(rec.checked)) {
      if (blockIds.has(id) && rec.checked[id]) checked[id] = true;
    }
    const progress = {};
    for (const id of Object.keys(rec.progress)) {
      if (goalIds.has(id)) progress[id] = rec.progress[id];
    }

    const changed =
      JSON.stringify(rec.blocks) !== JSON.stringify(newBlocks) ||
      JSON.stringify(rec.goals) !== JSON.stringify(newGoals) ||
      Object.keys(checked).length !== Object.keys(rec.checked).length ||
      Object.keys(progress).length !== Object.keys(rec.progress).length;

    if (changed) {
      rec.blocks = newBlocks;
      rec.goals = newGoals;
      rec.checked = checked;
      rec.progress = progress;
      await dayPut(rec);
    }
    return rec;
  }

  // Bir bloğun işaretini değiştir (sadece bugünün kaydında).
  async function toggleBlock(blockId) {
    const rec = await getTodayRecord();
    if (rec.checked[blockId]) delete rec.checked[blockId];
    else rec.checked[blockId] = true;
    await dayPut(rec);
    return rec;
  }

  // Bir hedefin ilerlemesini değiştir. 0 ile hedef toplamı arasında sıkışır.
  async function addGoalProgress(goalId, delta) {
    const rec = await getTodayRecord();
    const goal = (rec.goals || []).find((g) => g.id === goalId);
    if (!goal) return rec;

    const total = goalTotal(goal);
    const current = rec.progress[goalId] || 0;
    const next = Math.max(0, Math.min(total, current + delta));

    if (next <= 0) delete rec.progress[goalId];
    else rec.progress[goalId] = next;

    await dayPut(rec);
    return rec;
  }

  // Bir hedefi tek dokunuşla tamamla / sıfırla.
  async function toggleGoalDone(goalId) {
    const rec = await getTodayRecord();
    const goal = (rec.goals || []).find((g) => g.id === goalId);
    if (!goal) return rec;

    const total = goalTotal(goal);
    const current = rec.progress[goalId] || 0;
    if (current >= total) delete rec.progress[goalId];
    else rec.progress[goalId] = total;

    await dayPut(rec);
    return rec;
  }

  // Günün toplam durumu. Hedefler kısmi olarak da sayılır: 2 saatlik
  // hedefin 1 saati, yüzdeye yarım iş olarak yansır.
  function dayStats(rec) {
    const blocks = rec.blocks || [];
    const goals = rec.goals || [];
    const total = blocks.length + goals.length;

    let doneItems = 0;
    let fraction = 0;

    for (const b of blocks) {
      if (rec.checked[b.id]) {
        doneItems++;
        fraction += 1;
      }
    }
    for (const g of goals) {
      const goalMax = goalTotal(g);
      const done = Math.min(rec.progress[g.id] || 0, goalMax);
      const ratio = goalMax > 0 ? done / goalMax : 0;
      fraction += ratio;
      if (ratio >= 1) doneItems++;
    }

    const pct = total ? Math.round((fraction / total) * 100) : 0;
    return { total, doneItems, pct };
  }

  /* =========================================================
     4) TEMA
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
     5) ARAYÜZ RENDER
     ========================================================= */
  const el = {
    todayLabel: document.getElementById("today-label"),
    progressCount: document.getElementById("progress-count"),
    progressPct: document.getElementById("progress-pct"),
    progressBar: document.getElementById("progress-bar"),
    progressFill: document.getElementById("progress-fill"),
    blocksList: document.getElementById("blocks-list"),
    blocksEmpty: document.getElementById("blocks-empty"),
    goalsList: document.getElementById("goals-list"),
    goalsEmpty: document.getElementById("goals-empty"),
  };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Tik işareti SVG'si (animasyon için stroke-dash kullanır).
  function checkSVG() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 12.5 L9.5 18 L20 6.5" /></svg>'
    );
  }

  // Şu an içinde bulunulan blok (yalnızca başı ve sonu olanlar).
  function findActiveBlockId(blocks) {
    const n = nowMin();
    for (const b of blocks) {
      if (!isTime(b.start) || !isTime(b.end)) continue;
      const s = timeToMin(b.start);
      const e = timeToMin(b.end);
      // Gece yarısını aşan aralıkları da destekle (ör. 23:00–01:00).
      const inside = e > s ? n >= s && n < e : n >= s || n < e;
      if (inside) return b.id;
    }
    return null;
  }

  // Bugün içinde sırada bekleyen ilk blok.
  // Tamamlanmış bloklar aday değildir; sıra bir sonraki açık işe geçer.
  function findNextBlockId(blocks, activeId, checked) {
    const n = nowMin();
    let bestId = null;
    let bestVal = Infinity;
    for (const b of blocks) {
      if (b.id === activeId || !isTime(b.start) || checked[b.id]) continue;
      const s = timeToMin(b.start);
      if (s > n && s < bestVal) {
        bestVal = s;
        bestId = b.id;
      }
    }
    return bestId;
  }

  // Bugünün saatli bloklarını çiz.
  function renderBlocks(rec) {
    const blocks = sortBlocks(rec.blocks || []);
    el.blocksList.innerHTML = "";
    el.blocksEmpty.hidden = blocks.length !== 0;

    const activeId = findActiveBlockId(blocks);
    const nextId = findNextBlockId(blocks, activeId, rec.checked);

    for (const b of blocks) {
      const li = document.createElement("li");
      li.className = "block" + (rec.checked[b.id] ? " is-done" : "");
      li.dataset.id = b.id;

      const label = blockTimeLabel(b);
      let badge = "";
      if (b.id === activeId) badge = '<span class="badge badge--now">şimdi</span>';
      else if (b.id === nextId) badge = '<span class="badge">sıradaki</span>';
      if (b.id === activeId) li.classList.add("is-now");

      const metaHtml =
        label || badge
          ? `<span class="block__meta">` +
            (label ? `<span class="block__time">${escapeHtml(label)}</span>` : "") +
            badge +
            `</span>`
          : "";

      li.innerHTML =
        `<span class="block__check">${checkSVG()}</span>` +
        `<span class="block__body">` +
        `<span class="block__name">${escapeHtml(b.name)}</span>` +
        metaHtml +
        `</span>`;

      // Tüm satır dokunmatik hedef; tıklayınca işaret değişir.
      li.addEventListener("click", () => onToggleBlock(li, b.id));
      el.blocksList.appendChild(li);
    }
  }

  // Hedefleri çiz (sayaç + ilerleme çubuğu + adım butonları).
  function renderGoals(rec) {
    const goals = rec.goals || [];
    el.goalsList.innerHTML = "";
    el.goalsEmpty.hidden = goals.length !== 0;

    for (const g of goals) {
      const total = goalTotal(g);
      const done = Math.min(rec.progress[g.id] || 0, total);
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      const isDone = total > 0 && done >= total;

      const li = document.createElement("li");
      li.className = "goal" + (isDone ? " is-done" : "");
      li.dataset.id = g.id;

      li.innerHTML =
        `<div class="goal__head">` +
        `<span class="goal__name">${escapeHtml(g.name)}</span>` +
        `<span class="goal__value">${escapeHtml(goalValueLabel(g, done))}</span>` +
        `</div>` +
        `<div class="goal__bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" ` +
        `aria-valuenow="${pct}" aria-label="${escapeHtml(g.name)} ilerlemesi">` +
        `<div class="goal__fill" style="width:${pct}%"></div>` +
        `</div>` +
        `<div class="goal__actions">` +
        `<button class="goal__btn" type="button" data-act="dec">${escapeHtml(goalStepLabel(g, -1))}</button>` +
        `<button class="goal__btn" type="button" data-act="inc">${escapeHtml(goalStepLabel(g, 1))}</button>` +
        `<button class="goal__btn goal__btn--done" type="button" data-act="done">` +
        (isDone ? "Geri al" : "Bitir") +
        `</button>` +
        `</div>`;

      const step = goalStep(g);
      li.querySelector('[data-act="dec"]').addEventListener("click", () =>
        onGoalChange(g.id, () => addGoalProgress(g.id, -step))
      );
      li.querySelector('[data-act="inc"]').addEventListener("click", () =>
        onGoalChange(g.id, () => addGoalProgress(g.id, step))
      );
      li.querySelector('[data-act="done"]').addEventListener("click", () =>
        onGoalChange(g.id, () => toggleGoalDone(g.id))
      );

      el.goalsList.appendChild(li);
    }
  }

  // Gün ilerlemesi çubuğu + sayaç.
  function renderProgress(rec) {
    const { total, doneItems, pct } = dayStats(rec);
    el.progressCount.textContent = `${doneItems}/${total} tamamlandı`;
    el.progressPct.textContent = `%${pct}`;
    el.progressFill.style.width = pct + "%";
    el.progressBar.setAttribute("aria-valuenow", String(pct));
  }

  // Bir bloğa dokununca: anında UI güncelle, sonra kaydet.
  let badgeRefreshTimer = null;
  async function onToggleBlock(li, blockId) {
    // Küçük dokunma animasyonu.
    li.classList.add("tapped");
    setTimeout(() => li.classList.remove("tapped"), 180);

    const rec = await toggleBlock(blockId);
    li.classList.toggle("is-done", !!rec.checked[blockId]);
    renderProgress(rec);

    // "sıradaki" rozeti başka bir bloğa kaymış olabilir. Listeyi hemen
    // yeniden çizmek tik animasyonunu keseceği için animasyon bitince
    // tazeliyoruz; hızlı ard arda dokunuşlarda yalnızca sonuncusu geçerli.
    clearTimeout(badgeRefreshTimer);
    badgeRefreshTimer = setTimeout(async () => {
      if (!modal.root.hidden) return; // düzenleme açıkken karıştırma
      renderBlocks(await getTodayRecord());
    }, 300);
  }

  // Hedef değişikliklerinde ilgili satırı ve gün ilerlemesini tazele.
  async function onGoalChange(goalId, action) {
    const rec = await action();
    renderGoals(rec);
    renderProgress(rec);
  }

  // Tüm ekranı baştan çiz.
  async function renderAll() {
    const rec = await getTodayRecord();
    el.todayLabel.textContent = humanDate();
    renderBlocks(rec);
    renderGoals(rec);
    renderProgress(rec);
  }

  /* =========================================================
     6) DÜZENLEME MODALI (SEKMELİ)
     ========================================================= */
  const modal = {
    root: document.getElementById("editor-modal"),
    scrim: document.getElementById("editor-scrim"),
    title: document.getElementById("editor-title"),
    tabRoutine: document.getElementById("tab-routine"),
    tabGoals: document.getElementById("tab-goals"),
    panelRoutine: document.getElementById("panel-routine"),
    panelGoals: document.getElementById("panel-goals"),
    list: document.getElementById("editor-list"),
    goalsList: document.getElementById("editor-goals-list"),
    add: document.getElementById("editor-add"),
    addGoal: document.getElementById("editor-add-goal"),
    save: document.getElementById("editor-save"),
    cancel: document.getElementById("editor-cancel"),
    close: document.getElementById("editor-close"),
  };

  // Düzenleme sırasındaki geçici listeler.
  let draftBlocks = [];
  let draftGoals = [];

  function switchTab(which) {
    const routine = which === "routine";
    modal.tabRoutine.classList.toggle("is-active", routine);
    modal.tabGoals.classList.toggle("is-active", !routine);
    modal.tabRoutine.setAttribute("aria-selected", String(routine));
    modal.tabGoals.setAttribute("aria-selected", String(!routine));
    modal.panelRoutine.hidden = !routine;
    modal.panelGoals.hidden = routine;
  }

  async function openEditor(tab = "routine") {
    const [routine, goals] = await Promise.all([getRoutine(), getGoals()]);
    draftBlocks = cloneBlocks(routine);
    draftGoals = cloneGoals(goals);
    renderBlockEditor();
    renderGoalEditor();
    switchTab(tab);
    modal.root.hidden = false;
  }

  function closeEditor() {
    modal.root.hidden = true;
  }

  // --- Rutin (saatli blok) düzenleyici ---
  function renderBlockEditor() {
    modal.list.innerHTML = "";
    draftBlocks.forEach((b, idx) => {
      const row = document.createElement("li");
      row.className = "editor-row editor-row--block";
      row.innerHTML =
        `<div class="editor-row__times">` +
        `<input class="in-time" type="time" value="${escapeHtml(b.start)}" aria-label="Başlangıç saati" />` +
        `<span class="editor-row__dash">–</span>` +
        `<input class="in-time" type="time" value="${escapeHtml(b.end)}" aria-label="Bitiş saati" />` +
        `</div>` +
        `<div class="editor-row__main">` +
        `<input class="in-name" type="text" placeholder="Blok adı" ` +
        `value="${escapeHtml(b.name)}" aria-label="Blok adı" />` +
        `<button class="editor-row__del" type="button" aria-label="Sil">✕</button>` +
        `</div>`;

      const [startInput, endInput] = row.querySelectorAll(".in-time");
      startInput.addEventListener("input", (e) => (draftBlocks[idx].start = e.target.value));
      endInput.addEventListener("input", (e) => (draftBlocks[idx].end = e.target.value));
      row
        .querySelector(".in-name")
        .addEventListener("input", (e) => (draftBlocks[idx].name = e.target.value));
      row.querySelector(".editor-row__del").addEventListener("click", () => {
        draftBlocks.splice(idx, 1);
        renderBlockEditor();
      });

      modal.list.appendChild(row);
    });
  }

  function addDraftBlock() {
    draftBlocks.push({ id: uid(), start: "", end: "", name: "" });
    renderBlockEditor();
    const inputs = modal.list.querySelectorAll(".in-name");
    if (inputs.length) inputs[inputs.length - 1].focus();
  }

  // --- Hedef düzenleyici ---
  function renderGoalEditor() {
    modal.goalsList.innerHTML = "";
    draftGoals.forEach((g, idx) => {
      const row = document.createElement("li");
      row.className = "editor-row editor-row--goal";

      const units = [
        ["hour", "saat"],
        ["min", "dakika"],
        ["count", "adet"],
      ];
      const options = units
        .map(
          ([value, label]) =>
            `<option value="${value}"${g.unit === value ? " selected" : ""}>${label}</option>`
        )
        .join("");

      row.innerHTML =
        `<div class="editor-row__main">` +
        `<input class="in-name" type="text" placeholder="Hedef adı" ` +
        `value="${escapeHtml(g.name)}" aria-label="Hedef adı" />` +
        `<button class="editor-row__del" type="button" aria-label="Sil">✕</button>` +
        `</div>` +
        `<div class="editor-row__target">` +
        `<input class="in-target" type="number" min="0" step="0.5" inputmode="decimal" ` +
        `value="${escapeHtml(String(g.target))}" aria-label="Hedef miktarı" />` +
        `<select class="in-unit" aria-label="Hedef birimi">${options}</select>` +
        `</div>`;

      row
        .querySelector(".in-name")
        .addEventListener("input", (e) => (draftGoals[idx].name = e.target.value));
      row
        .querySelector(".in-target")
        .addEventListener("input", (e) => (draftGoals[idx].target = e.target.value));
      row.querySelector(".in-unit").addEventListener("change", (e) => {
        draftGoals[idx].unit = e.target.value;
      });
      row.querySelector(".editor-row__del").addEventListener("click", () => {
        draftGoals.splice(idx, 1);
        renderGoalEditor();
      });

      modal.goalsList.appendChild(row);
    });
  }

  function addDraftGoal() {
    draftGoals.push({ id: uid(), name: "", unit: "hour", target: 1 });
    renderGoalEditor();
    const inputs = modal.goalsList.querySelectorAll(".in-name");
    if (inputs.length) inputs[inputs.length - 1].focus();
  }

  async function saveEditor() {
    // Bloklar: boş isimlileri at, saatleri doğrula, saate göre sırala.
    const blocks = sortBlocks(
      draftBlocks
        .map((b) => ({
          id: b.id,
          start: isTime(b.start) ? b.start : "",
          end: isTime(b.end) ? b.end : "",
          name: (b.name || "").trim(),
        }))
        .filter((b) => b.name.length > 0)
    );

    // Hedefler: boş isimlileri ve sıfır/geçersiz hedefleri at.
    const goals = draftGoals
      .map((g) => {
        const unit = ["hour", "min", "count"].includes(g.unit) ? g.unit : "hour";
        let target = Number(String(g.target).replace(",", "."));
        if (!Number.isFinite(target) || target < 0) target = 0;
        // Dakika ve adet tam sayı olmalı; saat yarımlara izin verir.
        if (unit !== "hour") target = Math.round(target);
        return { id: g.id, name: (g.name || "").trim(), unit, target };
      })
      .filter((g) => g.name.length > 0 && goalTotal(g) > 0);

    await Promise.all([saveRoutine(blocks), saveGoals(goals)]);
    closeEditor();
    await renderAll(); // bugünün kaydı yeni şablona göre eşitlenir
  }

  /* =========================================================
     7) BAŞLATMA + SERVICE WORKER
     ========================================================= */
  function bindEvents() {
    document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
    document.getElementById("edit-routine").addEventListener("click", () => openEditor("routine"));
    document.getElementById("edit-goals").addEventListener("click", () => openEditor("goals"));

    modal.tabRoutine.addEventListener("click", () => switchTab("routine"));
    modal.tabGoals.addEventListener("click", () => switchTab("goals"));
    modal.add.addEventListener("click", addDraftBlock);
    modal.addGoal.addEventListener("click", addDraftGoal);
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

  // Gün dönümünü ve "şimdi" rozetini periyodik tazele.
  function startDayWatcher() {
    setInterval(async () => {
      if (dateKey() !== activeDayKey) {
        await maybeRolloverAndRender();
        return;
      }
      // Gün aynıysa yalnızca saat rozetleri kayar; blokları yeniden çiz.
      if (modal.root.hidden) {
        const rec = await getTodayRecord();
        renderBlocks(rec);
      }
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
    await migrateIfNeeded();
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
