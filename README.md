# Günlük Rutin Takipçisi

Offline çalışan, kuruluma gerek olmayan kişisel bir günlük rutin takip PWA'sı.
Saf HTML + CSS + vanilla JS — build adımı yok, harici framework yok.

## Çalıştırma

Tek klasör; herhangi bir statik sunucuyla açılır:

```bash
python3 -m http.server 8000
# tarayıcıda: http://localhost:8000
```

> Service worker'ın çalışması için dosyalar `http(s)` üzerinden servis
> edilmelidir (`file://` ile SW kaydolmaz). iPad'de Safari ile açıp
> **Paylaş → Ana Ekrana Ekle** dediğinizde tam ekran, internetsiz açılır.

## Dosya yapısı

| Dosya | Görev |
|-------|-------|
| `index.html` | Arayüz iskeleti |
| `style.css` | Tüm stiller; renkler `:root` içinde CSS değişkeni |
| `app.js` | Mantık: IndexedDB, render, rutin + hedef düzenleme, v1→v2 göçü |
| `manifest.json` | PWA manifesti (ana ekrana ekleme) |
| `sw.js` | Service worker (offline önbellek) |
| `icons/` | Uygulama simgeleri |

## İki bölüm: rutin ve hedefler

Uygulama günü iki farklı iş türüne ayırır:

- **Bugünün rutini** — belirli bir *saati* olan işler (`08:00`, `18:30 – 20:30`).
  Tek dokunuşla tiklenir. Liste saate göre kendiliğinden sıralanır; içinde
  bulunulan blok vurgulanır (`şimdi`), bir sonraki açık iş `sıradaki` rozetini alır.
- **Hedefler** — belirli bir saati olmayan, güne yayılan işler
  (`Kitap okuma — 2 saat`). Her hedefin bir sayacı ve ilerleme çubuğu vardır;
  gün içinde `+15dk` / `−15dk` ile parça parça işlenir, `Bitir` ile tek dokunuşta
  tamamlanır. Birim **saat**, **dakika** veya **adet** olabilir.

Gün ilerlemesi çubuğu ikisini birlikte sayar ve hedefleri **kısmi** olarak da
hesaba katar: 2 saatlik hedefin tamamlanan 1 saati, yüzdeye yarım iş olarak yansır.

## Veri modeli (IndexedDB — `routine-tracker`)

- **`settings`** (key-value)
  - `routine` → saatli bloklar: `[{ id, start, end, name }]`
    (`start`/`end` → `'HH:MM'` veya boş; `end` boşsa tek an)
  - `goals` → hedefler: `[{ id, name, unit, target }]`
    (`unit` → `'hour' | 'min' | 'count'`)
  - `theme` → `'light' | 'dark'`
  - `schemaVersion` → `2`
- **`days`** (anahtar: `YYYY-MM-DD`)
  - `{ date, blocks, checked:{ [id]: true }, goals, progress:{ [id]: sayı } }`
  - Her gün, o günkü blok ve hedeflerin bir **fotoğrafını** tutar; böylece
    şablonu sonradan değiştirince geçmiş günler bozulmaz ve her gün temiz başlar.
  - `progress` kanonik birimdedir: süre hedeflerinde **dakika**, adet
    hedeflerinde **adet**. `'hour'` yalnızca giriş/gösterim kolaylığıdır.

### v1 → v2 göçü

Eski sürümde tek bir liste vardı ve saat alanı serbest metindi. İlk açılışta
`app.js` bu metni ayrıştırıp işleri kendiliğinden ikiye böler — veri kaybı olmaz:

| Eski `time` değeri | Yeni yeri |
|--------------------|-----------|
| `08:00` | Rutin bloğu (başlangıç) |
| `18:30–20:30` | Rutin bloğu (aralık) |
| `2 saat`, `1,5 sa` | Hedef (saat) |
| `90 dk` | Hedef (dakika) |
| boş / tanınmayan | Saatsiz rutin bloğu |

Göç yalnızca bir kez çalışır (`schemaVersion` ile işaretlenir).

## Özellikler

- Saatli rutin blokları + tik kutuları (büyük dokunmatik hedefler)
- Saat girişi native seçiciyle (`input[type=time]`) — iPad'de tekerlek açılır
- Süre/adet hedefleri: sayaç, ilerleme çubuğu, kademeli işleme
- Gün ilerlemesi: `X/Y tamamlandı` + yüzdelik animasyonlu çubuk
- Yerel tarihe göre otomatik gün dönümü; dünün işaretleri bugüne taşınmaz
- Aydınlık/karanlık tema; seçim saklanır

## Temayı değiştirme

Tüm renkler `style.css` en üstündeki `:root` bloğunda tanımlıdır
("Renkleri buradan değiştir" yorumuna bakın). Karanlık tema değerleri
`[data-theme="dark"]` altındadır.
