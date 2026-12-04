# XAU/USD Telegram Trading Monitor & Signal Bot (v1 — Strict Read-Only)

Aplikasi pemantau chart **MT5 XAU/USD** secara real-time melalui **Telegram** (`grammy`, mendukung **Long Polling** dan **Webhook**) dengan arsitektur **100% Read-Only Advisory** pada v1, penyimpanan persisten **SQLite (`node:sqlite` WAL)**, serta tombol pintasan langsung ke **MT5 Web Terminal** (`https://web.metatrader.app/terminal`) untuk eksekusi manual cepat.

---

## Prasyarat Sistem
- **Node.js `>= 22.0.0`** (dibutuhkan untuk modul bawaan `node:sqlite`).
- **RAM VPS yang disarankan:**
  - **1 GB RAM** (Linux Ubuntu/Debian) cukup untuk mode `DATA_PROVIDER=metaapi` atau `mock`.
  - **Minimal 2 GB RAM** (Windows VPS) disarankan jika menjalankan `DATA_PROVIDER=mt5_bridge` bersama aplikasi MetaTrader 5 Desktop.

---

## Fitur Utama (v1 Read-Only)

### 1. Keamanan & Strict Read-Only Lock
- **Zero Order Execution & Zero Scraping:** Tidak ada kode eksekusi order di `src/` maupun `mql5/`, tidak ada browser scraping (`puppeteer`/`playwright`/`selenium`), dan diaudit otomatis oleh `tests/readOnlyGuard.test.ts`.
- **Fail-Fast Mode Guard:** `BOT_MODE` wajib bernilai `READ_ONLY`; aplikasi menolak start jika diubah.
- **Chat ID Whitelist & Webhook Secret:** Seluruh update Telegram divalidasi terhadap `ALLOWED_TELEGRAM_CHAT_ID`; mode Webhook memvalidasi header `X-Telegram-Bot-Api-Secret-Token` dengan `crypto.timingSafeEqual`.

### 2. Perintah Telegram Tersedia
- `/start` & `/help` — Menu interaktif inline keyboard & status sumber data.
- `/analisa` — Analisa lengkap **4-Gate Decision Engine** (Kalender & Sesi, Tren & Fundamental, Konfirmasi M15/H1 + VWAP + Liquidity Sweep + Tick Microstructure, Risk & Spread) beserta Skor Confluence (`0–100`), Lot, SL, TP1, TP2, atau zona `WAIT RETEST`.
- `/mode [strict|balanced]` — Ganti mode strategi:
  - `balanced` *(default)*: Tier 1 Swing (`1.0%` risk, Min RRR `1:2.0`) + Tier 2 Intraday Momentum (`0.5%` risk, Min RRR `1:1.5`) + rencana `WAIT RETEST` Fib `38.2%–61.8%`.
  - `strict`: Hanya sinyal Tier 1 Swing saat `D1` & `H4` searah dengan RRR `>= 1:2.0`.
- `/live [on|off]` — Live Monitor Real-Time yang mengedit satu pesan status secara berkala (`LIVE_UPDATE_INTERVAL_MS`).
- `/price` (alias `/xau`) — Harga Bid/Ask, Spread, perubahan harian, Sesi aktif, Harga vs VWAP / PDH / PDL, Tick Speed & Tick Pressure, Trend H4 & H1, RSI(14), ATR(14), dan Support/Resistance terdekat.
- `/chart [M15|H1|H4]` — Gambar candlestick chart via QuickChart.io (`AbortSignal.timeout`) dengan EMA 50, EMA 200, dan S/R.
- `/feed` — Status koneksi feed (`HEALTHY`, `INITIALIZING`, `STALE_DISCONNECTED`, `MARKET_CLOSED`), latency, simbol aktif, dan spesifikasi kontrak broker.
- `/news` — Jadwal berita High-Impact USD hari ini (WIB) & status `NEWS_BLACKOUT` (`±30` menit).
- `/macro [fed|risk]` — Lihat/ubah konteks makro manual (`/macro fed hawkish|neutral|dovish`, `/macro risk normal|elevated`) yang digabung dengan korelasi DXY.
- `/setalert <harga>`, `/alerts`, `/delalert <id>` — Price alert kustom (tersimpan permanen di SQLite).
- `/risk <modal_usd> [risk_persen]` — Kalkulator lot XAU/USD berbasis ATR(14) & spesifikasi kontrak broker (mendukung akun Standard `100 oz/lot` maupun Cent).
- `/signal [on|off|test]` — Kontrol auto-signal monitoring M15 atau kirim simulasi notifikasi 3-Tahap.

### 3. Lapisan Kuantitatif Live Market (`src/engine/` & `src/indicators/`)
- **Live Tick Microstructure & Dynamic Spread Guard (`src/engine/tickMicrostructureAnalyzer.ts`):**
  - Ring buffer tetap maks `300` tick (hemat RAM) untuk menghitung *Tick Velocity* (`velocityRatio` 60 detik vs baseline 15 menit) dan *Net Tick Pressure* (`-1` s/d `+1`).
  - Memblokir sinyal (`SPREAD_ANOMALY`) jika spread melebihi `MAX_SPREAD_POINTS` atau `1.8x` median spread 15 menit.
- **Session & Killzone Filter (`src/engine/sessionFilter.ts`):**
  - `ROLLOVER_BLACKOUT` (`03:55–06:05 WIB`): memblokir seluruh auto-signal.
  - `ASIAN_RANGE` (`06:06–13:59 WIB`): menaikkan ambang skor minimum (`70` di `balanced`, `82` di `strict`).
  - `LONDON_KILLZONE` (`14:00–18:59 WIB`) & `NY_OVERLAP_KILLZONE` (`19:00–23:30 WIB`): ambang normal (`60` / `75`).
  - `LATE_NY` (`23:31–03:54 WIB`): menaikkan ambang skor `+5` poin.
- **Intraday VWAP & PDH/PDL Guard (`src/indicators/vwapCalculator.ts`):**
  - VWAP M15 harian (reset `05:00 WIB`), `PDH`/`PDL`, serta `Asian High/Low` (`06:00–13:59 WIB`), lengkap dengan proteksi anti-chasing di depan `PDH`/`PDL` (`< 0.5 × ATR`) dan penalti deviasi ekstrem dari VWAP (`> 2.5 × ATR`).
- **Liquidity Sweep, Candle Conviction & Volatility Regime (`src/engine/technicalAnalyzer.ts` & `src/indicators/srDetector.ts`):**
  - Deteksi *Liquidity Sweep* (`0.15–0.65 × ATR`) terhadap S/R H1/H4, PDH/PDL, dan Asian High/Low.
  - Filter pasar sepi (`ATR(14) M15 < 0.70 × SMA(ATR(14), 50)`) serta rasio *Candle Conviction* (`body/range >= 0.55` untuk Engulfing/Marubozu, `dominantWick/range >= 0.60` untuk Pin Bar/Hammer/Shooting Star).
  - *S/R Position Guarantee*: Support selalu berada `<= harga` dan Resistance selalu `>= harga` agar tidak terjadi S/R terbalik.

### 4. Reliabilitas Produksi (VPS 1 GB RAM Friendly)
- **SQLite WAL Persistence (`src/storage/SqliteStateStore.ts` -> `data/bot-state.db`):** Menyimpan price alerts, flag `/signal` & `/live`, `liveMessageId`, cooldown sinyal & `WAIT RETEST`, state `FeedHealthMonitor`, `/macro`, `/mode`, serta daftar `update_id` (idempotency TTL 24 jam).
- **Rate Limiter & 429 Retry (`src/bot/telegramRateLimiter.ts`):** Priority queue keluar (memprioritaskan sinyal/alert di atas edit Live Monitor) dengan auto-retry HTTP `429` berbasis `parameters.retry_after`.
- **Bounded Worker Queue (`src/queue/BoundedTaskQueue.ts`):** Membatasi eksekusi tugas berat (`/analisa`, `/chart`, `/signal test`) maksimal `2` job paralel (`maxQueueSize: 20`, timeout `20s`).
- **Global Error & Timeout Guards:** Handler `unhandledRejection`, `uncaughtException`, `bot.catch`, timeout client Telegram `45s`, timeout QuickChart `8s`, timeout MT5 Bridge `10s`, serta *graceful shutdown* dengan drain polling loop.
- **Semua Timestamp Menggunakan WIB (`Asia/Jakarta`).**

---

## 1. Quick-Start Instan dengan Mode `mock` (Tanpa Kredensial MT5)

```bash
npm install
cp .env.example .env
```

Edit `.env` minimal pada bagian berikut:
```env
BOT_MODE=READ_ONLY
DATA_PROVIDER=mock
TELEGRAM_BOT_TOKEN=isi_token_dari_BotFather
ALLOWED_TELEGRAM_CHAT_ID=isi_chat_id_telegram_anda
MT5_WEB_TERMINAL_URL=https://web.metatrader.app/terminal
```

Build, uji, dan jalankan:
```bash
npm run build
npm test
npm start
```
Lalu buka bot Telegram Anda dan kirim `/start`, `/analisa`, `/price`, `/chart M15`, `/risk 1000 1`, atau `/signal test`.

---

## 2. Koneksi Data Live ke Akun Real MT5 FBS

> **KEAMANAN PENTING (v1 — NON-NEGOTIABLE):**
> Selama menggunakan v1 Read-Only, **WAJIB gunakan Investor Password (Read-Only)** akun MT5 FBS Anda — jangan pernah masukkan Master/Trader password. Dengan Investor Password, akun hanya bisa dibaca (harga, candle, info saldo) dan tidak mungkin mengeksekusi transaksi.

### Cara Mengambil MT5 Login, Server Name & Investor Password di Dashboard FBS
1. Masuk ke Personal Area / Dashboard FBS Anda (`https://fbs.com/cabinet/dashboard`).
2. Pilih akun trading **MT5 Real** (Standard / Cent / Pro) yang ingin dipantau.
3. Catat 3 informasi berikut dari detail akun MT5 Anda:
   - **MT5 Login** (nomor akun numerik).
   - **MT5 Server Name** (contoh: `FBS-Real` atau `FBS-Real-4` sesuai yang tertera di dashboard).
   - **Investor Password** (jika belum punya atau lupa, klik menu pengaturan password di detail akun FBS untuk membuat/mengatur **Investor Password (Read-Only)** yang berbeda dari Trader/Master Password).

### Langkah Beralih dari Mode `mock` ke Live (`metaapi` atau `mt5_bridge`)

#### Opsi A: `metaapi` (Headless Cloud — Cocok untuk VPS Linux 1 GB RAM / macOS)
1. Daftar di [MetaApi Cloud](https://app.metaapi.cloud/) dan tambahkan akun MT5 Real FBS menggunakan **MT5 Login**, **Server Name**, dan **Investor Password (Read-Only)**.
2. Pastikan status akun di MetaApi sudah `DEPLOYED` & `CONNECTED`, lalu salin `Account ID` dan `API Token`.
3. Ubah `.env` Anda:
   ```env
   DATA_PROVIDER=metaapi
   METAAPI_TOKEN=your_metaapi_token
   METAAPI_ACCOUNT_ID=your_metaapi_account_id
   MT5_SYMBOL=XAUUSD
   FEED_STALE_SECONDS=60
   ```
   *(Jika simbol di server FBS Anda memakai suffix seperti `XAUUSDc`, `XAUUSDm`, `XAUUSD.p`, atau `GOLD`, adapter `metaapi` akan melakukan **auto-discovery** dan membaca `contractSize` broker secara otomatis. `dailyOpen` di-cache per hari UTC untuk menghemat RPC).*

#### Opsi B: `mt5_bridge` (100% Gratis via MT5 Desktop Lokal / VPS Windows)
1. Login di aplikasi **MetaTrader 5 Desktop** memakai **MT5 Login**, **Server Name**, dan **Investor Password (Read-Only)**.
2. Ubah `.env` Anda:
   ```env
   DATA_PROVIDER=mt5_bridge
   BRIDGE_HOST=127.0.0.1
   BRIDGE_PORT=8787
   BRIDGE_API_KEY=ganti-dengan-secret-panjang-acak
   FEED_STALE_SECONDS=60
   ```
3. Buka MetaEditor pada terminal MT5 Anda, salin `mql5/XAU_MonitorBridge.mq5` ke folder `MQL5/Experts/`, lalu **Compile**.
4. Di MT5, buka **Tools -> Options -> Expert Advisors**:
   - Centang **Allow WebRequest for listed URL**.
   - Tambahkan `http://127.0.0.1:8787`.
5. Pasang EA `XAU_MonitorBridge` ke chart emas aktif (`XAUUSD` / `XAUUSDc` / `XAUUSDm`), biarkan `InpSymbol` kosong agar otomatis mengikuti `_Symbol` chart, dan samakan `InpApiKey` dengan `BRIDGE_API_KEY`.
   *(Catatan: Pada mode `mt5_bridge`, aplikasi MT5 Desktop & EA harus terus aktif agar feed tick tetap mengalir).*

### Opsi Transport Telegram (`polling` vs `webhook`)
Secara default bot memakai `TELEGRAM_TRANSPORT=polling` (tidak butuh domain/SSL). Jika ingin menggunakan Webhook di belakang reverse proxy HTTPS:
```env
TELEGRAM_TRANSPORT=webhook
WEBHOOK_HOST=127.0.0.1
WEBHOOK_PORT=8443
WEBHOOK_PATH=/telegram/webhook
WEBHOOK_SECRET_TOKEN=ganti-secret-minimal-8-karakter
```

### Verifikasi Koneksi Live Sebelum Menyalakan Bot
Jalankan skrip diagnostik terminal (membaca `.env` Anda tanpa menyalakan Telegram bot):
```bash
npm run verify:fbs
```
Cocokkan **Bid / Ask / Spread** yang tampil di terminal dengan **MT5 Web Terminal** (`https://web.metatrader.app/terminal`). Setelah cocok, jalankan `npm run build && npm start` (atau `npm run pm2:restart`), lalu kirim `/feed` dan `/analisa` di Telegram untuk memastikan status `HEALTHY` dan simbol/contract size terbaca benar.

---

## 3. Menjalankan di Background (PM2 Terpisah `PM2_HOME=~/.pm2-trade`)

Bot ini memakai direktori PM2 terpisah (`~/.pm2-trade`) agar tidak bercampur dengan bot lain di `~/.pm2`.

Build dan start menggunakan script helper di `package.json`:
```bash
mkdir -p logs
npm run build
npm run pm2:start
```

Cek status & pantau log khusus bot trade:
```bash
npm run pm2:status
npm run pm2:logs
npm run pm2:restart
npm run pm2:stop
```

*(Jika dijalankan di MacBook dan terhubung ke charger, Anda bisa memakai `caffeinate -s &` agar Mac tidak sleep; untuk operasional 24/7 yang lebih stabil disarankan menjalankan bot di VPS dan mematikan instance Mac dengan `npm run pm2:stop` agar tidak bentrok `409 Conflict`).*

---

## 4. Struktur Direktori Utama

```text
src/
├── bot/          # TelegramBot, formatters HTML, inline keyboards, rate limiter & webhook server
├── chart/        # QuickChartService (candlestick PNG tanpa browser headless)
├── config/       # env.ts (Zod validation + READ_ONLY lock) & strategyConfig.ts
├── engine/       # decisionValidator, technicalAnalyzer, fundamentalAnalyzer, liveAdvisory,
│                 # tickMicrostructureAnalyzer, sessionFilter, economicCalendar, AlertManager,
│                 # riskEngine, RiskCalculator, macroContextStore, strategyModeStore, TradeSignal
├── execution/    # ITradeExecutor & ReadOnlyNoOpExecutor (v1 no-op guard)
├── indicators/   # technical.ts (EMA/RSI/ATR/PA), srDetector.ts, vwapCalculator.ts
├── providers/    # MetaApi, MT5 Bridge, Mock, DxyProvider, FeedHealthMonitor, symbolResolver
├── queue/        # BoundedTaskQueue (concurrency 2, max 20)
├── services/     # MarketSnapshotService (unified tick/candle/spec fetcher)
├── storage/      # SqliteStateStore (node:sqlite WAL mode -> data/bot-state.db)
├── scripts/      # verifyFbsConnection.ts
└── utils/        # logger.ts, time.ts (WIB), errors.ts
mql5/
└── XAU_MonitorBridge.mq5
tests/            # 15 suite Vitest (unit, integrasi & audit read-only)
```

---

## 5. Upgrade Path ke v2 (Membuka Mode Read-Only)

Arsitektur v1 memisahkan **Signal Engine** (`TradeSignal` DTO + `SignalDispatcher`) dari **Execution Boundary** (`src/execution/ITradeExecutor.ts`). Jika suatu saat Anda ingin mengaktifkan eksekusi semi-otomatis atau otomatis di v2:

1. **Buat Adapter Executor Baru:**
   - Implementasikan interface `ITradeExecutor` pada file baru, misalnya `src/execution/MetaApiTradeExecutor.ts` (atau bridge executor).
   - Validasi batas risiko ketat (max lot, max daily loss, max open positions, validasi spread ulang sebelum kirim order).
2. **Buka Mode Baru pada Config (`src/config/env.ts`):**
   - Perluas validasi `BOT_MODE` agar mendukung `SEMI_AUTO` (meminta konfirmasi tombol Telegram sebelum eksekusi) atau `AUTO_EXECUTE` dengan explicit opt-in flag dan 2FA / confirmation guard.
3. **Tambahkan Konfirmasi Interaktif di Telegram (khusus `SEMI_AUTO`):**
   - Pada `TelegramBot.ts`, tambahkan tombol konfirmasi berbatas waktu (*TTL*) yang memanggil `ITradeExecutor.execute(signal)` hanya setelah user mengklik konfirmasi.
4. **Update `tests/readOnlyGuard.test.ts`:**
   - Sesuaikan policy test agar tetap memblokir browser scraping dan memvalidasi bahwa mode `READ_ONLY` tetap menjadi default aman.
5. **Ganti Kredensial Akun:**
   - Baru gunakan Master/Trader password pada lingkungan terisolasi setelah seluruh risk guard teruji di akun **Demo FBS** terlebih dahulu.
