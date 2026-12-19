# XAU/USD Telegram Trading Monitor & Signal Bot (v1 — Strict Read-Only)

Aplikasi pemantau chart **MT5 XAU/USD** secara real-time melalui **Telegram** (`grammy`, mendukung **Long Polling** dan **Webhook**) dengan arsitektur **100% Read-Only Advisory** pada v1, penyimpanan persisten **SQLite (`node:sqlite` WAL)**, serta tombol pintasan langsung ke **MT5 Web Terminal** (`https://web.metatrader.app/terminal`) untuk eksekusi manual cepat.

---

## Prasyarat Sistem
- **Node.js `>= 22.0.0`** (dibutuhkan untuk modul bawaan `node:sqlite`).
- **RAM VPS yang disarankan:**
  - **1 GB RAM** (Linux Ubuntu/Debian) cukup untuk mode `DATA_PROVIDER=deriv`, `ctrader`, `metaapi`, atau `mock`.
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
- `/scalp` (alias `/scalping`) — Analisa & Sinyal **Scalping** (`M1` + `M5` + `M15` + VWAP + S/R Headroom + Tick Microstructure) dengan target default **TP `$12` / SL `$12`** (misal entry `3690` -> BUY TP `3702` / SL `3678`, atau SELL TP `3678` / SL `3702`) beserta proteksi berita, spread, volatilitas, overextension, RSI, & S/R.
  - `/scalp on|off` — Aktifkan / matikan notifikasi auto-scalping.
  - `/scalp set <tp_usd> [sl_usd]` (serta `/scalp tp <usd>` / `/scalp sl <usd>`) — Ubah jarak TP & SL ($), atau `/scalp reset` untuk kembali ke `$12 / $12`.
  - `/scalp test [buy|sell]` — Kirim simulasi notifikasi sinyal scalping.
- `/forensic [HH:MM-HH:MM]` — Bedah forensik anatomi candle (`M1`/`M5`/`M15`), struktur pasar (VWAP, Asian H/L, H1 S/R, pre-midpoint sweep, BOS), DXY, & kalender ekonomi (default `20:20-20:40 WIB` / `15:20-15:40 MT5`).
- `/mode [strict|balanced]` — Ganti mode strategi:
  - `balanced` *(default)*: Tier 1 Swing (`1.0%` risk, Min RRR `1:2.0`) + Tier 2 Intraday Momentum (`0.5%` risk, Min RRR `1:1.5`) + rencana `WAIT RETEST` Fib `38.2%–61.8%`.
  - `strict`: Hanya sinyal Tier 1 Swing saat `D1` & `H4` searah dengan RRR `>= 1:2.0`.
- `/live [on|off]` — Live Monitor Real-Time yang mengedit satu pesan status secara berkala (`LIVE_UPDATE_INTERVAL_MS`, default `15000` ms).
- `/sesi` (alias `/session`) — Status & kontrol pengingat otomatis Sesi London (`14:30–17:00 WIB`) & Overlap London–New York (`19:30–22:30 WIB`) via `/sesi on|off|test [london|overlap]`.
- `/price` (alias `/xau`) — Harga Bid/Ask, Spread, perubahan harian, Sesi aktif, Harga vs VWAP / PDH / PDL, Tick Speed & Tick Pressure, Trend H4 & H1, RSI(14), ATR(14), dan Support/Resistance terdekat.
- `/chart [M1|M5|M15|H1|H4]` — Gambar candlestick chart via QuickChart.io (`AbortSignal.timeout`) dengan EMA, S/R, dan level setup.
- `/feed` — Status koneksi feed (`HEALTHY`, `INITIALIZING`, `STALE_DISCONNECTED`, `MARKET_CLOSED`), latency, simbol aktif, dan spesifikasi kontrak broker.
- `/news` — Jadwal berita USD hari ini (Tier-1 & Tier-2, dalam WIB) & status **4-Phase Asymmetric News Guard**.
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
- **Scalping Engine (`src/engine/scalpingEngine.ts` & `src/engine/scalpingConfigStore.ts`):**
  - Validator khusus scalping multi-timeframe (`M1` + `M5` EMA `9/21/50` + `M15` + `H1`/`H4`) dengan target default `TP $12 / SL $12` (dapat diatur via `/scalp set`), guard spread (`<= 7.5%` dari TP & spread anomaly), blokir sesi `Late NY` & sinyal counter-H1 saat sesi Asian, cek *overextension*, RSI, S/R headroom, serta konfirmasi tick flow.
- **4-Phase Asymmetric News Guard & Pre-News Positioning (`src/engine/preNewsPositioning.ts`, `src/engine/economicCalendar.ts`):**
  - Mempromosikan berita USD sensitif emas ke `TIER1_HIGH` (`NFP`, `CPI`, `Core PCE`, `PPI`, `FOMC`, `Powell`, `Retail Sales`, `GDP`, `ISM`, dll.) dan `TIER2_MODERATE` (`UoM`, `ADP`, `JOLTS`, `CB Consumer Confidence`).
  - Mendukung *Pre-News Positioning* (`T-180` s/d `T-45` menit, risk `0.5%`, Min RRR `1:2.0`, pengingat Break-Even `T-15` s/d `T-5` menit), jendela blackout rilis (`T-15..T+5` Tier-1 / `T-10..T+5` Tier-2), dan evaluasi *Post-News Continuation*.
- **Early Impulse Breakout & Overextension Guard (`src/engine/impulseBreakout.ts`):**
  - Deteksi momentum awal pasca-kompresi + sweep berlawanan dan pemblokiran *overextension* (`> 2.5 × H1 ATR` dari VWAP/session open).
- **Forensic Analyzer & Session Reminders (`src/engine/forensicAnalyzer.ts`, `src/engine/sessionReminder.ts`, `src/utils/timeNormalizer.ts`):**
  - Analisa forensik window candle lewat `/forensic` dan pengingat otomatis `Sesi London` (`14:30–17:00 WIB`) & `Overlap London–NY` (`19:30–22:30 WIB`) maksimal 1x/hari per window, dilengkapi dual timestamp **WIB (`Asia/Jakarta`) & MT5 Server (`UTC+2`)**.

### 4. Reliabilitas Produksi (VPS 1 GB RAM Friendly)
- **SQLite WAL Persistence (`src/storage/SqliteStateStore.ts` -> `data/bot-state.db`):** Menyimpan price alerts, flag `/signal`, `/live`, `/scalp`, `/sesi`, konfigurasi `/scalp` (TP/SL), `liveMessageId`, cooldown sinyal & `WAIT RETEST`, state `FeedHealthMonitor`, tracking pre-news reminder, `/macro`, `/mode`, serta daftar `update_id` (idempotency TTL 24 jam).
- **Rate Limiter 3-Tier & 429 Retry (`src/bot/telegramRateLimiter.ts`):** Antrean keluar 3 prioritas (`interactive` > `high` > `low`) sehingga respons perintah user tidak pernah terblokir oleh edit Live Monitor maupun antrean alert background, lengkap dengan auto-retry HTTP `429` berbasis `parameters.retry_after` dan backoff adaptif Live Monitor.
- **Bounded Worker Queue (`src/queue/BoundedTaskQueue.ts`):** Membatasi eksekusi tugas berat (`/analisa`, `/scalp`, `/forensic`, `/chart`, `/signal test`) maksimal `2` job paralel (`maxQueueSize: 20`, timeout `20s`).
- **Global Error & Timeout Guards:** Handler `unhandledRejection`, `uncaughtException`, `bot.catch`, pemulihan polling otomatis jika terjadi network glitch / `409 Conflict`, timeout client Telegram `45s`, timeout QuickChart `8s`, timeout MT5 Bridge `10s`, serta *graceful shutdown* dengan drain polling loop.
- **Semua Timestamp Menggunakan WIB (`Asia/Jakarta`)** (serta tampilan dual WIB + MT5 Server `UTC+2` pada laporan analisis/forensik).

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

### Langkah Beralih dari Mode `mock` ke Live (`deriv`, `ctrader`, `metaapi`, atau `mt5_bridge`)

#### Opsi D (Gratis Instan Tanpa KYC & Tanpa MT5 Desktop): `deriv` (Deriv WebSocket API)
1. Tidak perlu daftar API key maupun menunggu KYC (langsung memakai public WebSocket endpoint `wss://api.derivws.com/trading/v1/options/ws/public` untuk simbol `frxXAUUSD`).
2. Ubah `.env` Anda:
   ```env
   DATA_PROVIDER=deriv
   DERIV_APP_ID=1089
   DERIV_SYMBOL=frxXAUUSD
   DEFAULT_EQUITY_USD=1000
   MAX_SPREAD_POINTS=80
   ```
   *(Menyediakan live tick Bid/Ask dan OHLC `M1`, `M5`, `M15`, `H1`, `H4`, `D1` secara real-time, serta memakai `DEFAULT_EQUITY_USD` untuk kalkulasi lot. `MAX_SPREAD_POINTS=80` disarankan karena spread normal `frxXAUUSD` berkisar 60–70 points. Eksekusi manual tetap melalui MT5 Web Terminal FBS).*

#### Opsi C (Gratis Permanen & Tanpa MT5 Desktop): `ctrader` (cTrader Open API)
1. Daftar/login **cTID** gratis di [cTrader Open API Portal](https://openapi.ctrader.com/) dan pastikan Anda sudah punya minimal 1 akun **cTrader Demo** gratis (bisa dibuat di `app.ctrader.com` atau broker cTrader mana saja).
2. Di portal developer cTrader, buka **Applications -> New Application**, salin **Client ID** & **Client Secret**.
3. Buka tab **Playground** di aplikasi tersebut, pilih scope **Accounts / Read-only**, klik **Get Token**, lalu salin **Access Token** & **Refresh Token**.
4. Ubah `.env` Anda:
   ```env
   DATA_PROVIDER=ctrader
   CTRADER_CLIENT_ID=your_client_id
   CTRADER_CLIENT_SECRET=your_client_secret
   CTRADER_ACCESS_TOKEN=your_access_token
   CTRADER_REFRESH_TOKEN=your_refresh_token
   CTRADER_ACCOUNT_ID=
   CTRADER_ENVIRONMENT=demo
   CTRADER_USE_DEFAULT_EQUITY=true
   MT5_SYMBOL=XAUUSD
   ```
   *(Biarkan `CTRADER_ACCOUNT_ID` kosong agar bot melakukan auto-discovery akun Demo Anda. Dengan `CTRADER_USE_DEFAULT_EQUITY=true`, perhitungan lot otomatis memakai `DEFAULT_EQUITY_USD` agar sesuai modal akun FBS Anda, bukan saldo virtual Demo cTrader. Catatan: harga spot & spread mengikuti feed broker cTrader Demo, dan eksekusi manual tetap lewat tombol MT5 Web Terminal FBS).*

#### Opsi A: `metaapi` (Headless Cloud — Cocok untuk VPS Linux 1 GB RAM / macOS)
1. Daftar di [MetaApi Cloud](https://app.metaapi.cloud/) dan tambahkan akun MT5 Real FBS menggunakan **MT5 Login**, **Server Name**, dan **Investor Password (Read-Only)**.
2. Pastikan status akun di MetaApi sudah `DEPLOYED` & `CONNECTED` (disarankan pilih server tipe `cloud-g2` agar hemat kuota trial), lalu salin `Account ID` dan `API Token`.
3. Ubah `.env` Anda:
   ```env
   DATA_PROVIDER=metaapi
   METAAPI_TOKEN=your_metaapi_token
   METAAPI_ACCOUNT_ID=your_metaapi_account_id
   MT5_SYMBOL=XAUUSD
   FEED_STALE_SECONDS=60

   # Proteksi Kuota & Free Trial MetaApi (sudah punya default aman)
   METAAPI_USE_STREAMING=true
   METAAPI_QUOTE_INTERVAL_MS=5000
   METAAPI_MAX_REST_CALLS_PER_MINUTE=15
   METAAPI_MAX_REST_CALLS_PER_HOUR=180
   METAAPI_MAX_REST_CALLS_PER_DAY=1500
   METAAPI_MIN_REQUEST_GAP_MS=350
   METAAPI_ACCOUNT_CACHE_SECONDS=300
   METAAPI_AUTO_DEPLOY=true
   METAAPI_UNDEPLOY_ON_WEEKEND=false
   ```
   *(Adapter `metaapi` otomatis memakai **WebSocket Streaming + Cache Bar-Close Inkremental** sehingga `getTick()` dan `getAccountInfo()` tidak memanggil RPC berulang tiap 5 detik, request historis diantrekan 1-per-1 dengan jeda `350 ms`, dan HTTP `429` ditangani dengan cooldown + fallback cache lokal. Aktifkan `METAAPI_UNDEPLOY_ON_WEEKEND=true` jika ingin akun otomatis `undeploy` saat akhir pekan Sabtu 05:15–Senin 04:45 WIB untuk menghemat jam hosting trial. Jika simbol di server FBS memakai suffix seperti `XAUUSDc`, `XAUUSDm`, `XAUUSD.p`, atau `GOLD`, adapter melakukan **auto-discovery** dan membaca `contractSize` broker otomatis).*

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

### Verifikasi Koneksi Live & Skrip Diagnostik CLI
Jalankan skrip diagnostik terminal (membaca `.env` Anda tanpa menyalakan Telegram bot):
```bash
npm run verify:fbs
```
Cocokkan **Bid / Ask / Spread** yang tampil di terminal dengan **MT5 Web Terminal** (`https://web.metatrader.app/terminal`). Setelah cocok, jalankan `npm run build && npm start` (atau `npm run pm2:restart`), lalu kirim `/feed` dan `/analisa` di Telegram untuk memastikan status `HEALTHY` dan simbol/contract size terbaca benar.

Skrip utilitas lain yang tersedia di `package.json`:
- `npm run forensic:window` — Menjalankan analisa forensik window candle langsung di CLI (`src/scripts/forensicCandleWindow.ts`).
- `npm run validate:parity` — Memvalidasi konsistensi keputusan antara auto-signal, `/analisa`, dan `/live` di berbagai skenario (`src/scripts/validateDecisionParity.ts`).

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
├── bot/          # TelegramBot, formatters HTML, inline keyboards, rate limiter 3-tier & webhook server
├── chart/        # QuickChartService (candlestick PNG tanpa browser headless)
├── config/       # env.ts (Zod validation + READ_ONLY lock) & strategyConfig.ts
├── engine/       # decisionValidator, decisionSimulator, scalpingEngine, scalpingConfigStore,
│                 # technicalAnalyzer, fundamentalAnalyzer, liveAdvisory, forensicAnalyzer,
│                 # impulseBreakout, preNewsPositioning, tickMicrostructureAnalyzer, sessionFilter,
│                 # sessionReminder, economicCalendar, AlertManager, riskEngine, RiskCalculator,
│                 # macroContextStore, strategyModeStore, TradeSignal
├── execution/    # ITradeExecutor & ReadOnlyNoOpExecutor (v1 no-op guard)
├── indicators/   # technical.ts (EMA/RSI/ATR/PA), srDetector.ts, vwapCalculator.ts
├── providers/    # MetaApi, metaApiResourceLimiter, CTrader, Deriv, MT5 Bridge, Mock,
│                 # DxyProvider, FeedHealthMonitor, symbolResolver
├── queue/        # BoundedTaskQueue (concurrency 2, max 20)
├── services/     # MarketSnapshotService (unified tick/candle/spec fetcher)
├── storage/      # SqliteStateStore (node:sqlite WAL mode -> data/bot-state.db)
├── scripts/      # verifyFbsConnection.ts, forensicCandleWindow.ts, validateDecisionParity.ts
└── utils/        # logger.ts, time.ts (WIB), timeNormalizer.ts (WIB + MT5), errors.ts
mql5/
└── XAU_MonitorBridge.mq5
tests/            # 26 suite Vitest (125 test: unit, integrasi, parity & audit read-only)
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
