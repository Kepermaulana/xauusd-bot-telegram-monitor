# XAU/USD Telegram Trading Monitor & Signal Bot (v1 — Strict Read-Only)

Aplikasi pemantau chart **MT5 XAU/USD** secara real-time melalui **Telegram** (Long Polling via `grammy`) dengan arsitektur **100% Read-Only Advisory** pada v1 dan tombol pintasan langsung ke **MT5 Web Terminal** (`https://web.metatrader.app/terminal`) untuk eksekusi manual cepat.

---

## Fitur Utama (v1 Read-Only)
- **Strict Read-Only Lock:** Zero kode eksekusi order di `src/` maupun `mql5/`, zero browser scraping (`puppeteer`/`playwright`/`selenium`), dan diaudit otomatis oleh `tests/readOnlyGuard.test.ts`.
- **Pantau Harga & Chart Real-Time:**
  - `/start` & `/help` — Menu interaktif inline keyboard.
  - `/price` (alias `/xau`) — Bid, Ask, Spread, perubahan harian, Trend H4 & H1 (EMA 50 vs EMA 200), RSI(14), ATR(14), Support/Resistance, dan Bias singkat.
  - `/chart [M15|H1|H4]` — Gambar candlestick chart via QuickChart.io (tanpa browser headless) dengan EMA 50, EMA 200, dan S/R terdekat.
  - `/setalert <harga>`, `/alerts`, `/delalert <id>` — Price alert kustom.
  - `/risk <modal_usd> [risk_persen]` — Kalkulator lot XAU/USD (Contract Size 100 oz/lot) berbasis ATR(14).
- **Signal Engine Multi-Timeframe Confluence (Closed M15 Candle):**
  - Evaluasi trend H4 & H1 + pullback M15 ke EMA 50 / Support-Resistance + RSI(14) + konfirmasi Price Action (Engulfing / Pin Bar).
  - Anti-repainting (hanya candle M15 yang sudah *closed*), anti-spam deduplication & cooldown, filter spread maksimal.
  - Kontrol via `/signal on`, `/signal off`, `/signal test`.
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

Build dan jalankan:
```bash
npm run build
npm test
npm start
```
Lalu buka bot Telegram Anda dan kirim `/start`, `/price`, `/chart M15`, `/risk 1000 1`, atau `/signal test`.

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

#### Opsi A: `metaapi` (Headless Cloud — Cocok untuk macOS)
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
   *(Jika simbol di server FBS Anda memakai suffix seperti `XAUUSDc`, `XAUUSDm`, `XAUUSD.p`, atau `GOLD`, adapter `metaapi` akan melakukan **auto-discovery** dan membaca `contractSize` broker secara otomatis).*

#### Opsi B: `mt5_bridge` (100% Gratis via MT5 Desktop Lokal / Wine / VM)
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

### Verifikasi Koneksi Live Sebelum Menyalakan Bot
Jalankan skrip diagnostik terminal (membaca `.env` Anda tanpa menyalakan Telegram bot):
```bash
npm run verify:fbs
```
Cocokkan **Bid / Ask / Spread** yang tampil di terminal dengan **MT5 Web Terminal** (`https://web.metatrader.app/terminal`). Setelah cocok, jalankan `npm run build && npm start` (atau `pm2 restart ecosystem.config.js`), lalu kirim `/feed` di Telegram untuk memastikan status `HEALTHY` dan simbol/contract size terbaca benar.

---

## 3. Menjalankan di Background macOS (PM2 Terpisah `PM2_HOME=~/.pm2-trade` + `caffeinate`)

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
```

Agar MacBook tidak tidur (*sleep*) saat laptop dibiarkan menyala sebagai server monitoring:
```bash
caffeinate -dimsu &
```
*(Atau gunakan `caffeinate -s` jika MacBook terhubung ke charger).*

---

## 4. Upgrade Path ke v2 (Membuka Mode Read-Only)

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
