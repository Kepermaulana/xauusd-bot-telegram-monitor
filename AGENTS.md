# AGENTS.md — Security & Architecture Rules (XAU/USD Telegram Monitor & Signal Bot)

## 1. Strict Read-Only Lock (v1)
This project is strictly locked to **100% READ-ONLY MONITORING & ADVISORY** in v1. Every developer and AI agent modifying this repository MUST obey these rules:

1. **NO WEB SCRAPING OF MT5 WEB TERMINAL OR BROKER CABINET:**
   - NEVER use `puppeteer`, `playwright`, `selenium`, or HTTP scrapers to log into or extract data from `https://web.metatrader.app/terminal` or `https://fbs.com/cabinet/dashboard`.
   - `MT5_WEB_TERMINAL_URL` in `.env` (`https://web.metatrader.app/terminal`) is ONLY used as a quick URL inline keyboard button in Telegram messages for manual human execution.

2. **ZERO ORDER EXECUTION CODE IN v1:**
   - In TypeScript (`src/`): NEVER write, import, or call any order execution methods (such as market/limit/stop order placement, position modification, closing, or order cancellation). Only use read-only market data and account info methods.
   - In MQL5 (`mql5/`): NEVER include `<Trade\Trade.mqh>` and NEVER write order-sending calls. MQL5 scripts may ONLY read ticks (`SymbolInfoTick`), candles (`CopyRates`), and read-only account metrics (`AccountInfoDouble`), then forward them via HTTP POST to the local bridge server.
   - Do not even place forbidden execution or scraping identifiers inside comments in `src/` or `mql5/`, because `tests/readOnlyGuard.test.ts` enforces strict static auditing across all files in those directories.

3. **CLEAN EXTENSION BOUNDARY FOR v2:**
   - `BOT_MODE` environment variable MUST default to `READ_ONLY` and the application MUST fail-fast at startup if `BOT_MODE !== 'READ_ONLY'` in v1.
   - All trade recommendations must flow as standardized `TradeSignal` DTOs through an internal event dispatcher.
   - Order execution is abstracted behind `ITradeExecutor` (`src/execution/ITradeExecutor.ts`), with `ReadOnlyNoOpExecutor` (`src/execution/ReadOnlyNoOpExecutor.ts`) as the sole implementation in v1. Do NOT add a live execution adapter in v1.

4. **NO TRADING COMMANDS ON TELEGRAM (v1):**
   - Telegram commands and inline callbacks are strictly limited to monitoring, charts, price alerts, risk calculation, signal toggling/testing, and opening the MT5 Web Terminal URL.
   - NEVER add `/buy`, `/sell`, `/execute`, `/close`, or order-executing callback actions in v1.

5. **INVESTOR PASSWORD ONLY:**
   - All documentation (`.env.example`, `README.md`) must instruct users to connect MT5 FBS accounts using the **Investor Password (Read-Only)** during v1.

6. **MANDATORY AUTOMATED SAFETY AUDIT:**
   - `tests/readOnlyGuard.test.ts` must always remain enabled and pass under `npm test`. Any PR or change introducing forbidden order execution or browser scraping patterns into `src/` or `mql5/` must fail CI/tests immediately.
