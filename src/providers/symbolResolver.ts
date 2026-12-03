import { SymbolSpecification } from './IMarketDataProvider.js';

export const FBS_GOLD_CANDIDATES: readonly string[] = [
  'XAUUSD',
  'XAUUSDc',
  'XAUUSDm',
  'XAUUSD.p',
  'GOLD',
];

export interface SymbolResolutionResult {
  symbol: string;
  autoDiscovered: boolean;
  matchedFromRequested: boolean;
}

/**
 * Resolves the requested gold symbol against the broker's available symbol list.
 * Falls back to known FBS gold suffixes (XAUUSD, XAUUSDc, XAUUSDm, XAUUSD.p, GOLD)
 * and prefix matches when the exact requested symbol is absent.
 */
export function resolveGoldSymbol(
  requestedSymbol: string,
  availableSymbols: string[]
): SymbolResolutionResult {
  const cleaned = requestedSymbol.trim();
  const normalizedAvailable = availableSymbols.map((s) => s.trim()).filter(Boolean);

  if (normalizedAvailable.length === 0) {
    throw new Error('Daftar simbol dari broker kosong; gagal melakukan auto-discovery simbol emas.');
  }

  // 1. Exact match with requested symbol
  if (normalizedAvailable.includes(cleaned)) {
    return { symbol: cleaned, autoDiscovered: false, matchedFromRequested: true };
  }

  // 2. Case-insensitive match with requested symbol
  const requestedLower = cleaned.toLowerCase();
  const ciMatch = normalizedAvailable.find((s) => s.toLowerCase() === requestedLower);
  if (ciMatch) {
    return {
      symbol: ciMatch,
      autoDiscovered: ciMatch !== cleaned,
      matchedFromRequested: true,
    };
  }

  // 3. Auto-discovery against known FBS gold symbol variants
  for (const candidate of FBS_GOLD_CANDIDATES) {
    const exactCandidate = normalizedAvailable.find((s) => s === candidate);
    if (exactCandidate) {
      return { symbol: exactCandidate, autoDiscovered: true, matchedFromRequested: false };
    }
    const ciCandidate = normalizedAvailable.find(
      (s) => s.toLowerCase() === candidate.toLowerCase()
    );
    if (ciCandidate) {
      return { symbol: ciCandidate, autoDiscovered: true, matchedFromRequested: false };
    }
  }

  // 4. Prefix fallback for any broker-specific suffix (e.g., XAUUSD.ecn, GOLDmicro)
  const prefixMatch = normalizedAvailable.find((s) => {
    const lower = s.toLowerCase();
    return lower.startsWith('xauusd') || lower.startsWith('gold');
  });
  if (prefixMatch) {
    return { symbol: prefixMatch, autoDiscovered: true, matchedFromRequested: false };
  }

  throw new Error(
    `Simbol "${cleaned}" maupun varian emas FBS (${FBS_GOLD_CANDIDATES.join(', ')}) tidak ditemukan di akun broker.`
  );
}

/**
 * Derives decimal digits from broker tickSize/pointSize (e.g., 0.01 -> 2, 0.001 -> 3).
 */
export function deriveDigitsFromPoint(pointSize: number, fallbackDigits = 2): number {
  if (!Number.isFinite(pointSize) || pointSize <= 0) {
    return fallbackDigits;
  }
  const derived = Math.round(-Math.log10(pointSize));
  return Number.isFinite(derived) && derived >= 0 && derived <= 8 ? derived : fallbackDigits;
}

export function createDefaultXauSpecification(
  symbol: string,
  pointSize = 0.01
): SymbolSpecification {
  return {
    symbol,
    contractSize: 100,
    digits: deriveDigitsFromPoint(pointSize, 2),
    pointSize,
    minVolume: 0.01,
    maxVolume: 50,
    volumeStep: 0.01,
  };
}
