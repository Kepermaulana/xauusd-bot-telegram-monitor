import { MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp } from '../utils/time.js';

export type AlertDirection = 'ABOVE' | 'BELOW';

export interface PriceAlert {
  id: number;
  targetPrice: number;
  direction: AlertDirection;
  createdAtWib: string;
}

export interface TriggeredAlert {
  alert: PriceAlert;
  triggeredPrice: number;
  triggeredAtWib: string;
}

export class AlertManager {
  private nextId = 1;
  private readonly alerts = new Map<number, PriceAlert>();
  private readonly stateStore?: SqliteStateStore;

  constructor(stateStore?: SqliteStateStore) {
    this.stateStore = stateStore;
    if (this.stateStore) {
      for (const item of this.stateStore.listAlerts()) {
        this.alerts.set(item.id, item);
        this.nextId = Math.max(this.nextId, item.id + 1);
      }
    }
  }

  public addAlert(targetPrice: number, currentPrice: number): PriceAlert {
    const roundedTarget = roundPrice(targetPrice, 2);
    const direction: AlertDirection = roundedTarget >= currentPrice ? 'ABOVE' : 'BELOW';
    const createdAtWib = formatWibTimestamp(Date.now());

    const alert: PriceAlert = this.stateStore
      ? this.stateStore.insertAlert(roundedTarget, direction, createdAtWib)
      : {
          id: this.nextId++,
          targetPrice: roundedTarget,
          direction,
          createdAtWib,
        };

    this.alerts.set(alert.id, alert);
    return alert;
  }

  public listAlerts(): PriceAlert[] {
    return Array.from(this.alerts.values()).sort((a, b) => a.id - b.id);
  }

  public removeAlert(id: number): boolean {
    const deleted = this.alerts.delete(id);
    if (this.stateStore) {
      return this.stateStore.deleteAlert(id) || deleted;
    }
    return deleted;
  }

  public evaluateTick(tick: MarketTick): TriggeredAlert[] {
    const price = tick.bid;
    const triggered: TriggeredAlert[] = [];

    for (const alert of this.alerts.values()) {
      const hit =
        (alert.direction === 'ABOVE' && price >= alert.targetPrice) ||
        (alert.direction === 'BELOW' && price <= alert.targetPrice);

      if (hit) {
        triggered.push({
          alert,
          triggeredPrice: price,
          triggeredAtWib: formatWibTimestamp(tick.timestampMs),
        });
        this.alerts.delete(alert.id);
        this.stateStore?.deleteAlert(alert.id);
      }
    }

    return triggered;
  }
}
