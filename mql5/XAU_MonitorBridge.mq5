//+------------------------------------------------------------------+
//|                                          XAU_MonitorBridge.mq5   |
//|        STRICT READ-ONLY MT5 -> Node.js HTTP Telemetry Bridge     |
//|  HANYA membaca Bid/Ask, Spread, Spec, OHLC Candles & Account.    |
//|  DILARANG KERAS mengirim order atau memodifikasi posisi di v1.   |
//+------------------------------------------------------------------+
#property copyright "XAU/USD Telegram Monitor (Read-Only v1)"
#property version   "1.10"
#property strict

input string InpServerBaseUrl     = "http://127.0.0.1:8787"; // Tambahkan URL ini ke MT5 -> Tools -> Options -> Expert Advisors -> Allow WebRequest
input string InpApiKey            = "change-this-to-a-strong-random-secret";
input string InpSymbol            = "";                      // Kosongkan agar otomatis memakai _Symbol chart aktif (mis. XAUUSD, XAUUSDc, XAUUSDm)
input int    InpTickIntervalSec   = 3;
input int    InpCandleIntervalSec = 15;
input int    InpCandlesCount      = 240;

string   g_symbol         = "";
datetime g_lastTickPush   = 0;
datetime g_lastCandlePush = 0;

//+------------------------------------------------------------------+
//| Expert initialization function                                   |
//+------------------------------------------------------------------+
int OnInit()
{
   g_symbol = (StringLen(InpSymbol) > 0) ? InpSymbol : _Symbol;
   EventSetTimer(1);
   Print("[XAU_MonitorBridge] Read-Only Bridge started for active chart symbol: ", g_symbol);
   PushTickAndAccount();
   PushCandlesAllTimeframes();
   return(INIT_SUCCEEDED);
}

//+------------------------------------------------------------------+
//| Expert deinitialization function                                 |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   EventKillTimer();
   Print("[XAU_MonitorBridge] Stopped");
}

//+------------------------------------------------------------------+
//| Timer function                                                   |
//+------------------------------------------------------------------+
void OnTimer()
{
   datetime now = TimeCurrent();

   if(now - g_lastTickPush >= InpTickIntervalSec)
   {
      PushTickAndAccount();
      g_lastTickPush = now;
   }

   if(now - g_lastCandlePush >= InpCandleIntervalSec)
   {
      PushCandlesAllTimeframes();
      g_lastCandlePush = now;
   }
}

//+------------------------------------------------------------------+
//| Map ENUM_ACCOUNT_TRADE_MODE to JSON label                        |
//+------------------------------------------------------------------+
string GetAccountTypeLabel()
{
   long mode = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   if(mode == ACCOUNT_TRADE_MODE_REAL)    return "REAL";
   if(mode == ACCOUNT_TRADE_MODE_CONTEST) return "CONTEST";
   return "DEMO";
}

long GetServerUtcOffsetSec()
{
   long rawDiff = (long)TimeCurrent() - (long)TimeGMT();
   long tradeServerDiff = (long)TimeTradeServer() - (long)TimeGMT();
   if(TimeCurrent() <= 0 || MathAbs(rawDiff - tradeServerDiff) > 300)
   {
      rawDiff = tradeServerDiff;
   }
   return (long)MathRound((double)rawDiff / 900.0) * 900;
}

//+------------------------------------------------------------------+
//| Push live Bid/Ask, Spread, ContractSize & read-only account info |
//+------------------------------------------------------------------+
void PushTickAndAccount()
{
   MqlTick tick;
   if(!SymbolInfoTick(g_symbol, tick))
   {
      Print("[XAU_MonitorBridge] Gagal membaca SymbolInfoTick untuk ", g_symbol);
      return;
   }

   int    digits       = (int)SymbolInfoInteger(g_symbol, SYMBOL_DIGITS);
   double pointSize    = SymbolInfoDouble(g_symbol, SYMBOL_POINT);
   double contractSize = SymbolInfoDouble(g_symbol, SYMBOL_TRADE_CONTRACT_SIZE);
   double minVolume    = SymbolInfoDouble(g_symbol, SYMBOL_VOLUME_MIN);
   double maxVolume    = SymbolInfoDouble(g_symbol, SYMBOL_VOLUME_MAX);
   double volumeStep   = SymbolInfoDouble(g_symbol, SYMBOL_VOLUME_STEP);
   long   spreadPoints = SymbolInfoInteger(g_symbol, SYMBOL_SPREAD);
   double dailyOpen    = iOpen(g_symbol, PERIOD_D1, 0);

   double balance      = AccountInfoDouble(ACCOUNT_BALANCE);
   double equity       = AccountInfoDouble(ACCOUNT_EQUITY);
   int    leverage     = (int)AccountInfoInteger(ACCOUNT_LEVERAGE);
   long   login        = AccountInfoInteger(ACCOUNT_LOGIN);
   string currency     = AccountInfoString(ACCOUNT_CURRENCY);
   string serverName   = AccountInfoString(ACCOUNT_SERVER);
   string brokerName   = AccountInfoString(ACCOUNT_COMPANY);
   string accountType  = GetAccountTypeLabel();
   long   utcOffsetSec = GetServerUtcOffsetSec();
   long   serverTimeMs = (long)TimeCurrent() * 1000;
   long   utcTimeMs    = ((long)TimeCurrent() - utcOffsetSec) * 1000;

   string json = StringFormat(
      "{\"symbol\":\"%s\",\"bid\":%s,\"ask\":%s,\"spreadPoints\":%I64d,\"timeMs\":%I64d,\"serverTimeMs\":%I64d,\"utcOffsetSec\":%I64d,\"dailyOpen\":%s,\"balance\":%.2f,\"equity\":%.2f,\"currency\":\"%s\",\"leverage\":%d,\"contractSize\":%.2f,\"digits\":%d,\"pointSize\":%.5f,\"minVolume\":%.2f,\"maxVolume\":%.2f,\"volumeStep\":%.2f,\"server\":\"%s\",\"broker\":\"%s\",\"accountType\":\"%s\",\"login\":%I64d}",
      g_symbol,
      DoubleToString(tick.bid, digits),
      DoubleToString(tick.ask, digits),
      spreadPoints,
      utcTimeMs,
      serverTimeMs,
      utcOffsetSec,
      DoubleToString(dailyOpen, digits),
      balance,
      equity,
      currency,
      leverage,
      contractSize,
      digits,
      pointSize,
      minVolume,
      maxVolume,
      volumeStep,
      serverName,
      brokerName,
      accountType,
      login
   );

   PostJson(InpServerBaseUrl + "/api/mt5/tick", json);
}

//+------------------------------------------------------------------+
//| Push closed OHLC candles for M1, M5, M15, H1, H4, D1             |
//+------------------------------------------------------------------+
void PushCandlesAllTimeframes()
{
   PushCandlesForTimeframe("M1",  PERIOD_M1);
   PushCandlesForTimeframe("M5",  PERIOD_M5);
   PushCandlesForTimeframe("M15", PERIOD_M15);
   PushCandlesForTimeframe("H1",  PERIOD_H1);
   PushCandlesForTimeframe("H4",  PERIOD_H4);
   PushCandlesForTimeframe("D1",  PERIOD_D1);
}

void PushCandlesForTimeframe(string tfLabel, ENUM_TIMEFRAMES tf)
{
   MqlRates rates[];
   ArraySetAsSeries(rates, false);
   // Shift 1 mengambil candle yang sudah closed (anti-repainting)
   int copied = CopyRates(g_symbol, tf, 1, InpCandlesCount, rates);
   if(copied <= 0)
   {
      Print("[XAU_MonitorBridge] CopyRates gagal untuk ", tfLabel, " (", g_symbol, ")");
      return;
   }

   int  digits       = (int)SymbolInfoInteger(g_symbol, SYMBOL_DIGITS);
   long utcOffsetSec = GetServerUtcOffsetSec();
   string items = "";
   for(int i = 0; i < copied; i++)
   {
      long timeMs = ((long)rates[i].time - utcOffsetSec) * 1000;
      string row = StringFormat(
         "{\"timeMs\":%I64d,\"open\":%s,\"high\":%s,\"low\":%s,\"close\":%s,\"volume\":%I64d}",
         timeMs,
         DoubleToString(rates[i].open, digits),
         DoubleToString(rates[i].high, digits),
         DoubleToString(rates[i].low, digits),
         DoubleToString(rates[i].close, digits),
         rates[i].tick_volume
      );
      if(i > 0) items += ",";
      items += row;
   }

   string payload = StringFormat(
      "{\"symbol\":\"%s\",\"timeframe\":\"%s\",\"utcNormalized\":true,\"utcOffsetSec\":%I64d,\"candles\":[%s]}",
      g_symbol, tfLabel, utcOffsetSec, items
   );

   PostJson(InpServerBaseUrl + "/api/mt5/candles", payload);
}

//+------------------------------------------------------------------+
//| HTTP POST helper via WebRequest                                  |
//+------------------------------------------------------------------+
void PostJson(string url, string jsonBody)
{
   char postData[];
   char result[];
   string resultHeaders;

   int len = StringToCharArray(jsonBody, postData, 0, WHOLE_ARRAY, CP_UTF8);
   if(len > 0) ArrayResize(postData, len - 1);

   string headers = "Content-Type: application/json\r\nX-API-KEY: " + InpApiKey + "\r\n";
   int status = WebRequest("POST", url, headers, 3000, postData, result, resultHeaders);

   if(status == -1)
   {
      int err = GetLastError();
      Print("[XAU_MonitorBridge] WebRequest error ", err, " ke ", url);
   }
   else if(status >= 400)
   {
      Print("[XAU_MonitorBridge] HTTP ", status, " dari ", url, ": ", CharArrayToString(result));
   }
}
//+------------------------------------------------------------------+
