import { TradeSignal } from '../engine/TradeSignal.js';
import { createLogger } from '../utils/logger.js';
import { formatWibTimestamp } from '../utils/time.js';
import { ExecutionReceipt, ITradeExecutor } from './ITradeExecutor.js';

const logger = createLogger('ReadOnlyNoOpExecutor');

/**
 * Sole executor implementation in v1.
 * Always rejects order placement and records an audit log entry.
 */
export class ReadOnlyNoOpExecutor implements ITradeExecutor {
  public readonly mode = 'READ_ONLY';

  public async execute(signal: TradeSignal): Promise<ExecutionReceipt> {
    const timestampWib = formatWibTimestamp(new Date());
    const reason = 'Eksekusi diblokir: bot berjalan pada mode v1 READ_ONLY advisory.';

    logger.info('No-Op Execution Guard triggered', {
      symbol: signal.symbol,
      side: signal.side,
      entry: signal.entry,
      stopLoss: signal.stopLoss,
      takeProfit1: signal.takeProfit1,
      recommendedLot: signal.recommendedLot,
      mode: this.mode,
    });

    return {
      executed: false,
      mode: this.mode,
      reason,
      timestampWib,
    };
  }
}
