import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { StrategyMode } from './strategyModeStore.js';
import { WIB_TIMEZONE } from '../utils/time.js';

export type TradingSessionId =
  | 'ROLLOVER_BLACKOUT'
  | 'ASIAN_RANGE'
  | 'LONDON_KILLZONE'
  | 'NY_OVERLAP_KILLZONE'
  | 'LATE_NY';

export interface SessionEvaluation {
  session: TradingSessionId;
  displayLabel: string;
  wibClock: string;
  isBlackout: boolean;
  minBalancedScore: number;
  minStrictScore: number;
  scorePenaltyApplied: number;
  detail: string;
}

const SESSION_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: WIB_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function getWibHourMinute(nowMs: number): { hour: number; minute: number; clock: string } {
  const parts = SESSION_FORMATTER.formatToParts(new Date(nowMs));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const rawHour = Number(map.get('hour') ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get('minute') ?? '0');
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return { hour, minute, clock: `${hh}:${mm} WIB` };
}

/**
 * Classifies current WIB time into institutional trading sessions & rollover blackout.
 */
export function evaluateTradingSession(nowMs: number = Date.now()): SessionEvaluation {
  const { hour, minute, clock } = getWibHourMinute(nowMs);
  const minutesOfDay = hour * 60 + minute;

  // 03:55 - 06:05 WIB -> Rollover Blackout
  if (minutesOfDay >= 3 * 60 + 55 && minutesOfDay <= 6 * 60 + 5) {
    return {
      session: 'ROLLOVER_BLACKOUT',
      displayLabel: '⛔ ROLLOVER BLACKOUT',
      wibClock: clock,
      isBlackout: true,
      minBalancedScore: 100,
      minStrictScore: 100,
      scorePenaltyApplied: 40,
      detail: `Rollover server (${clock}, 03:55–06:05 WIB): sinyal otomatis diblokir karena spread & likuiditas tidak stabil.`,
    };
  }

  // 06:00 - 13:59 WIB (after 06:05 rollover) -> Asian Range
  if (minutesOfDay > 6 * 60 + 5 && minutesOfDay <= 13 * 60 + 59) {
    return {
      session: 'ASIAN_RANGE',
      displayLabel: '🌏 ASIAN RANGE',
      wibClock: clock,
      isBlackout: false,
      minBalancedScore: STRATEGY_CONFIG.sessions.asianBalancedScoreMin,
      minStrictScore: STRATEGY_CONFIG.sessions.asianStrictScoreMin,
      scorePenaltyApplied: 10,
      detail: `Sesi Asia (${clock}): rawan fakeout, ambang skor dinaikkan (Balanced >= ${STRATEGY_CONFIG.sessions.asianBalancedScoreMin}, Strict >= ${STRATEGY_CONFIG.sessions.asianStrictScoreMin}).`,
    };
  }

  // 14:00 - 18:59 WIB -> London Killzone
  if (minutesOfDay >= 14 * 60 && minutesOfDay <= 18 * 60 + 59) {
    return {
      session: 'LONDON_KILLZONE',
      displayLabel: '🇬🇧 LONDON KILLZONE',
      wibClock: clock,
      isBlackout: false,
      minBalancedScore: STRATEGY_CONFIG.confluence.minScore,
      minStrictScore: STRATEGY_CONFIG.confluence.strongScore,
      scorePenaltyApplied: 0,
      detail: `London Killzone (${clock}): likuiditas institusi optimal.`,
    };
  }

  // 19:00 - 23:30 WIB -> NY Overlap Killzone
  if (minutesOfDay >= 19 * 60 && minutesOfDay <= 23 * 60 + 30) {
    return {
      session: 'NY_OVERLAP_KILLZONE',
      displayLabel: '🇺🇸 NY OVERLAP',
      wibClock: clock,
      isBlackout: false,
      minBalancedScore: STRATEGY_CONFIG.confluence.minScore,
      minStrictScore: STRATEGY_CONFIG.confluence.strongScore,
      scorePenaltyApplied: 0,
      detail: `NY Overlap Killzone (${clock}): likuiditas institusi puncak.`,
    };
  }

  // 23:31 - 03:54 WIB -> Late NY
  const penalty = STRATEGY_CONFIG.sessions.lateNyPenaltyPoints;
  return {
    session: 'LATE_NY',
    displayLabel: '🌙 LATE NY',
    wibClock: clock,
    isBlackout: false,
    minBalancedScore: STRATEGY_CONFIG.confluence.minScore + penalty,
    minStrictScore: STRATEGY_CONFIG.confluence.strongScore + penalty,
    scorePenaltyApplied: penalty,
    detail: `Late NY (${clock}): ambang skor dinaikkan +${penalty} poin.`,
  };
}

export function getRequiredScoreForSession(
  session: SessionEvaluation,
  mode: StrategyMode
): number {
  return mode === 'strict' ? session.minStrictScore : session.minBalancedScore;
}
