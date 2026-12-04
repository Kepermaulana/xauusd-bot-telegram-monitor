import { EventEmitter } from 'node:events';
import { Timeframe } from '../providers/IMarketDataProvider.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('SignalDispatcher');

export type SignalSide = 'BUY' | 'SELL';

/**
 * Standardized TradeSignal DTO produced by SignalEngine.
 * Dispatched to Telegram notifier in v1 and ready for ITradeExecutor in v2.
 */
export interface TradeSignal {
  symbol: string;
  timeframe: Timeframe;
  side: SignalSide;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  rrr: number;
  recommendedLot: number;
  spread: number;
  reasons: string[];
  timestampWib: string;
  candleTimeMs: number;
}

export class SignalDispatcher {
  private readonly emitter = new EventEmitter();
  private static readonly SIGNAL_EVENT = 'trade_signal';

  public onSignal(listener: (signal: TradeSignal) => void | Promise<void>): void {
    this.emitter.on(SignalDispatcher.SIGNAL_EVENT, (signal: TradeSignal) => {
      Promise.resolve(listener(signal)).catch((error: unknown) => {
        logger.error('Signal listener error', { error: getErrorMessage(error) });
      });
    });
  }

  public emitSignal(signal: TradeSignal): void {
    this.emitter.emit(SignalDispatcher.SIGNAL_EVENT, signal);
  }

  public removeAllListeners(): void {
    this.emitter.removeAllListeners(SignalDispatcher.SIGNAL_EVENT);
  }
}
