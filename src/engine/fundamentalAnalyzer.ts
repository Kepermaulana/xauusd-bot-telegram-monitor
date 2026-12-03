import { DxySnapshot } from '../providers/dxyProvider.js';
import { MacroState } from './macroContextStore.js';

export type FundamentalBias = 'BULLISH' | 'BEARISH' | 'NEUTRAL';

export interface FundamentalAnalysisResult {
  score: number; // -3 to +3 towards XAU/USD
  bias: FundamentalBias;
  dxy: DxySnapshot;
  macro: MacroState;
  dxyScore: number;
  fedScore: number;
  safeHavenScore: number;
  reasons: string[];
}

/**
 * Computes Fundamental Score (-3 to +3) for XAU/USD from:
 * 1) Inverse DXY direction (-1 / 0 / +1)
 * 2) Fed Rate Stance (-1 / 0 / +1)
 * 3) Global Safe Haven Risk Sentiment (0 / +1)
 */
export function evaluateFundamental(
  dxy: DxySnapshot,
  macro: MacroState
): FundamentalAnalysisResult {
  const dxyScore =
    dxy.trend === 'WEAKENING' ? 1 : dxy.trend === 'STRENGTHENING' ? -1 : 0;

  const fedScore =
    macro.fedStance === 'DOVISH' ? 1 : macro.fedStance === 'HAWKISH' ? -1 : 0;

  const safeHavenScore = macro.safeHavenRisk === 'ELEVATED' ? 1 : 0;

  const rawScore = dxyScore + fedScore + safeHavenScore;
  const score = Math.max(-3, Math.min(3, rawScore));
  const bias: FundamentalBias =
    score > 0 ? 'BULLISH' : score < 0 ? 'BEARISH' : 'NEUTRAL';

  const dxyLabel =
    dxy.trend === 'WEAKENING'
      ? `DXY Melemah (${dxy.price ?? 'N/A'}) → +1 XAU BUY`
      : dxy.trend === 'STRENGTHENING'
        ? `DXY Menguat (${dxy.price ?? 'N/A'}) → -1 XAU SELL`
        : `DXY Netral (${dxy.price ?? 'N/A'}) → 0`;

  const fedLabel =
    macro.fedStance === 'DOVISH'
      ? 'The Fed DOVISH → +1 XAU BUY'
      : macro.fedStance === 'HAWKISH'
        ? 'The Fed HAWKISH → -1 XAU SELL'
        : 'The Fed NEUTRAL → 0';

  const riskLabel =
    macro.safeHavenRisk === 'ELEVATED'
      ? 'Safe Haven ELEVATED → +1 XAU BUY'
      : 'Safe Haven NORMAL → 0';

  return {
    score,
    bias,
    dxy,
    macro,
    dxyScore,
    fedScore,
    safeHavenScore,
    reasons: [dxyLabel, fedLabel, riskLabel],
  };
}
