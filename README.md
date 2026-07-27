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
| `app.js` | Mantık: IndexedDB, render, seri, ısı haritası |
| `manifest.json` | PWA manifesti (ana ekrana ekleme) |
| `sw.js` | Service worker (offline önbellek) |
| `icons/` | Uygulama simgeleri |

## Veri modeli (IndexedDB — `routine-tracker`)

- **`settings`** (key-value)
  - `routine` → düzenlenebilir şablon: `[{ id, time, name }]`
  - `theme` → `'light' | 'dark'`
- **`days`** (anahtar: `YYYY-MM-DD`)
  - `{ date, blocks:[{id,time,name}], checked:{ [id]: true } }`
  - Her gün, o günkü blokların bir **fotoğrafını** tutar; böylece şablonu
    sonradan değiştirince geçmiş günlerin oranı bozulmaz ve her gün temiz
    başlar.

## Özellikler

- Bugünün blokları + tik kutuları (büyük dokunmatik hedefler)
- Gün ilerlemesi: `X/Y tamamlandı` + yüzdelik animasyonlu çubuk
- Seri: günün ≥ %70'ini tutturunca artar, kırılınca sıfırlanır; güncel + en uzun
- Son 14 günün ısı haritası (tamamlanma oranına göre renk koyuluğu)
- Yerel tarihe göre otomatik gün dönümü; dünün işaretleri bugüne taşınmaz
- Aydınlık/karanlık tema; seçim saklanır

## Temayı değiştirme

Tüm renkler `style.css` en üstündeki `:root` bloğunda tanımlıdır
("Renkleri buradan değiştir" yorumuna bakın). Karanlık tema değerleri
`[data-theme="dark"]` altındadır.
