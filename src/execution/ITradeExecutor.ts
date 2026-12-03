import { TradeSignal } from '../engine/TradeSignal.js';

export interface ExecutionReceipt {
  executed: boolean;
  mode: string;
  reason: string;
  timestampWib: string;
}

/**
 * Clean extension boundary for v2.
 * In v1, only ReadOnlyNoOpExecutor is implemented and active.
 */
export interface ITradeExecutor {
  readonly mode: string;
  execute(signal: TradeSignal): Promise<ExecutionReceipt>;
}
