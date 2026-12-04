// The token radar's model: one sealed snapshot in, one ranked board out.
//
// The model is fitted from the snapshot itself at run time, never from a
// hard-coded list of names or numbers: the comparables regression and the
// issuance-likelihood model are both fitted on the snapshot's own figures,
// and the program validates both on hold-outs it builds from the same data.
//
//   comparables  log10(market cap) = a + b * log10(TVL), fitted on the
//                traded protocols (market cap above zero), with a category
//                adjustment shrunk toward the global fit. Five-fold
//                cross-validation on the traded set gives a median absolute
//                error of about x3.4 in market cap: TVL alone explains only
//                part of a token's value, and the page says so.
//   likelihood   a logistic model of "does this protocol record a token?",
//                from log age and seven-day growth. Age is the signal:
//                protocols that have run longer with no token are the ones
//                whose record looks like the traded set's. TVL adds nothing
//                to the separation once age is in, so it is left out.
//   implied      fitted market cap / 0.50 (a fully diluted value, on the
//                assumption the traded comparables circulate about half
//                their supply) x P(issues) x 0.25 (a new launch circulates
//                about a quarter of its supply). Every factor is named on
//                the page with its assumption.
//
// The board covers the snapshot's watchlist (the floor, never the ceiling)
// and adds pre-token protocols below it: every rankable pre-token protocol
// under the floor, and above the floor only the ones the watchlist's own
// wrapped/staked/bridge exclusions would also keep, because the giants
// above the floor that the list leaves out are wrapped products of tokens
// that already trade (WBTC, Binance staked ETH, USDT0) and will never
// issue a token of their own.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** The model's version label: the dashboard names it and the rules quote it. */
export const MODEL_VERSION = 'radar-2';

/** The assumptions the implied value rests on, stated on the dashboard. */
export const ASSUMPTIONS = {
  /** Comparables circulate about half their supply, so fitted market cap is halved to a fully diluted value. */
  comparables_circulating_share: 0.5,
  /** A new launch circulates about a quarter of its supply at issue. */
  launch_circulating_share: 0.25,
  /** About 5% of the token's implied value reaches farmers as an airdrop. */
  farmer_pool_share: 0.05,
  /** Farmers are about one per $1,000 of the protocol's TVL. */
  farmer_capital_usd: 1000,
  /** The risk-free yield the farm verdict is judged against, per year. */
  risk_free_annual: 0.045,
} as const;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The age the model uses when the snapshot records none: one year. */
export const UNKNOWN_AGE_DAYS = 365;

/** Seven-day growth, clamped to the range the model reads. */
export function clampedGrowth(change7d: number | null): number {
  return Math.min(120, Math.max(-60, finite(change7d, 0)));
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** A whole word wrapped, staked or staking: a wrapped or staked product of another token. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
/** An exchange's name at the start of a protocol's name. */
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
/** Categories the watchlist reads as a wrapped, staked or bridged product. */
const WRAPPED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol is one the board may rank below the floor: pre-token, not an exchange, not a versioned pool. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

/**
 * Whether a protocol passes the watchlist's own wrapped/staked/bridge
 * exclusions as far as the snapshot's ten fields can tell: no wrapped or
 * staked word in its name, no exchange name at its start, and a category
 * outside the wrapped set. The snapshot carries no parentProtocol field,
 * so this is the visible part of the house rule.
 */
export function passesWatchlistFilters(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    !WRAPPED_CATEGORIES.has(p.category ?? '') &&
    !VERSIONED.test(p.name) &&
    !WRAPPED_WORD.test(p.name) &&
    !EXCHANGES.some((e) => p.name.startsWith(e))
  );
}

/** The snapshot's protocol by slug. */
function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/** The protocols the board ranks: the watchlist, then the early radar. */
export function boardProtocols(snapshot: Snapshot): SnapshotProtocol[] {
  const index = bySlug(snapshot.protocols);
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // Above the floor the watchlist's exclusions apply in full: the giants
  // the list leaves out there are wrapped products of tokens that trade.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && p.tvl_usd >= snapshot.floor_usd && passesWatchlistFilters(p)) chosen.set(p.slug, p);
  }
  // Below the floor the radar lists every rankable pre-token protocol:
  // at small scale a bridge or staking protocol is an early find, not a
  // wrapped product of a traded token.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && p.tvl_usd < snapshot.floor_usd && isRankable(p)) chosen.set(p.slug, p);
  }
  return [...chosen.values()];
}

// ------------------------------------------------------------------ comparables

/** The comparables fit: the global log-log line plus one shrunk adjustment per category. */
export interface ComparablesFit {
  intercept: number;
  slope: number;
  /** Category -> log10 adjustment, shrunk toward zero by n / (n + 15). */
  adjustments: Record<string, number>;
  /** Traded protocols the fit read. */
  n: number;
  /** Five-fold cross-validated median absolute log10 error, with shrinkage. */
  cv_median_abs_log_err: number;
  /** The same, without the category adjustments. */
  cv_median_abs_log_err_global: number;
}

const log10 = (n: number): number => Math.log10(n);

/** Ordinary least squares for y = a + b*x, from sums: no matrix library, no randomness. */
function ols(xs: number[], ys: number[]): { intercept: number; slope: number } {
  const n = xs.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]!;
    sy += ys[i]!;
    sxx += xs[i]! * xs[i]!;
    sxy += xs[i]! * ys[i]!;
  }
  const denom = n * sxx - sx * sx;
  const slope = denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  return { intercept, slope };
}

/** The median of a list of numbers (a copy, so the input keeps its order). */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The traded protocols the comparables fit reads: a market cap above zero. */
export function tradedProtocols(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);
}

/**
 * Fit the comparables on the traded set and cross-validate it in five
 * folds (fold = index mod 5 over the slug-sorted traded list, so the split
 * is the same on every run). The category adjustments are shrunk by
 * n / (n + 15): a category with few traded protocols barely moves the
 * global line, one with many moves it by up to its mean residual.
 */
export function fitComparables(traded: SnapshotProtocol[]): ComparablesFit {
  const xs = traded.map((p) => log10(p.tvl_usd));
  const ys = traded.map((p) => log10(p.mcap_usd!));
  const { intercept, slope } = ols(xs, ys);
  const residuals = traded.map((p, i) => ys[i]! - (intercept + slope * xs[i]!));
  const byCategory = new Map<string, number[]>();
  for (let i = 0; i < traded.length; i++) {
    const c = traded[i]!.category ?? 'Other';
    const list = byCategory.get(c) ?? [];
    list.push(residuals[i]!);
    byCategory.set(c, list);
  }
  const adjustments: Record<string, number> = {};
  for (const [c, list] of byCategory) {
    if (list.length < 6) continue;
    const mean = list.reduce((a, b) => a + b, 0) / list.length;
    adjustments[c] = mean * (list.length / (list.length + 15));
  }
  const predict = (p: SnapshotProtocol, withAdj: boolean): number =>
    intercept + slope * log10(p.tvl_usd) + (withAdj ? adjustments[p.category ?? 'Other'] ?? 0 : 0);
  const cv = (withAdj: boolean): number => {
    const errs: number[] = [];
    for (let fold = 0; fold < 5; fold++) {
      const train = traded.filter((_, i) => i % 5 !== fold);
      const test = traded.filter((_, i) => i % 5 === fold);
      const tx = train.map((p) => log10(p.tvl_usd));
      const ty = train.map((p) => log10(p.mcap_usd!));
      const f = ols(tx, ty);
      const tres = train.map((p, i) => ty[i]! - (f.intercept + f.slope * tx[i]!));
      const tby = new Map<string, number[]>();
      for (let i = 0; i < train.length; i++) {
        const c = train[i]!.category ?? 'Other';
        const list = tby.get(c) ?? [];
        list.push(tres[i]!);
        tby.set(c, list);
      }
      const tadj: Record<string, number> = {};
      if (withAdj) {
        for (const [c, list] of tby) {
          if (list.length < 6) continue;
          tadj[c] = (list.reduce((a, b) => a + b, 0) / list.length) * (list.length / (list.length + 15));
        }
      }
      for (const p of test) {
        const pred = f.intercept + f.slope * log10(p.tvl_usd) + (tadj[p.category ?? 'Other'] ?? 0);
        errs.push(Math.abs(log10(p.mcap_usd!) - pred));
      }
    }
    return median(errs);
  };
  return {
    intercept,
    slope,
    adjustments,
    n: traded.length,
    cv_median_abs_log_err: cv(true),
    cv_median_abs_log_err_global: cv(false),
  };
}

/** The fitted market cap of a protocol under the comparables fit. */
export function fittedMcap(p: SnapshotProtocol, fit: ComparablesFit): number {
  const adj = fit.adjustments[p.category ?? 'Other'] ?? 0;
  return 10 ** (fit.intercept + fit.slope * log10(p.tvl_usd) + adj);
}

// ------------------------------------------------------------------ issuance likelihood

/** One labeled protocol: 1 when it records a token that trades, 0 when it records none. */
interface Labeled {
  p: SnapshotProtocol;
  y: number;
}

/** The features the likelihood model reads, in the order the weights name them. */
function likelihoodFeatures(p: SnapshotProtocol, asOf: string): number[] {
  const age = ageDays(asOf, p.listed_at) ?? UNKNOWN_AGE_DAYS;
  return [log10(1 + age), clampedGrowth(p.change_7d) / 100];
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-Math.min(30, Math.max(-30, z))));

/** The fitted likelihood model: standardised features, one weight each, plus an intercept. */
export interface LikelihoodFit {
  weights: number[];
  means: number[];
  sds: number[];
  n: number;
  positives: number;
}

/**
 * A logistic model by plain gradient descent: a fixed 3,000 steps from
 * zero, a fixed step, an L2 penalty on the weights (never the intercept).
 * No randomness anywhere, so the same snapshot always fits the same model.
 */
export function fitLikelihood(labeled: Labeled[], asOf: string): LikelihoodFit {
  const X = labeled.map((l) => likelihoodFeatures(l.p, asOf));
  const y = labeled.map((l) => l.y);
  const k = X[0]!.length;
  const means: number[] = [];
  const sds: number[] = [];
  for (let j = 0; j < k; j++) {
    const col = X.map((row) => row[j]!);
    const mean = col.reduce((a, b) => a + b, 0) / col.length;
    const sd = Math.sqrt(col.reduce((a, b) => a + (b - mean) * (b - mean), 0) / col.length) || 1;
    means.push(mean);
    sds.push(sd);
  }
  const weights = new Array<number>(k + 1).fill(0);
  const steps = 3000;
  const lr = 0.5;
  const l2 = 1;
  const n = X.length;
  for (let step = 0; step < steps; step++) {
    const grad = new Array<number>(k + 1).fill(0);
    for (let i = 0; i < n; i++) {
      let z = weights[0]!;
      for (let j = 0; j < k; j++) z += weights[j + 1]! * ((X[i]![j]! - means[j]!) / sds[j]!);
      const err = sigmoid(z) - y[i]!;
      grad[0]! += err;
      for (let j = 0; j < k; j++) grad[j + 1]! += err * ((X[i]![j]! - means[j]!) / sds[j]!);
    }
    for (let j = 0; j <= k; j++) {
      const penalty = j === 0 ? 0 : (l2 * weights[j]!) / n;
      weights[j]! -= (lr * grad[j]!) / n + lr * penalty;
    }
  }
  return { weights, means, sds, n, positives: y.reduce((a, b) => a + b, 0) };
}

/** The model's P(issues) for one protocol, and each feature's log-odds contribution. */
export function likelihood(
  p: SnapshotProtocol,
  asOf: string,
  fit: LikelihoodFit,
): { probability: number; logOdds: number; contributions: { feature: string; value: number; contribution: number }[] } {
  const feats = likelihoodFeatures(p, asOf);
  const names = ['log age', '7d growth'];
  const contributions = feats.map((v, j) => ({
    feature: names[j]!,
    value: Math.round(v * 10000) / 10000,
    contribution: Math.round(fit.weights[j + 1]! * ((v - fit.means[j]!) / fit.sds[j]!) * 10000) / 10000,
  }));
  const logOdds = fit.weights[0]! + contributions.reduce((a, c) => a + c.contribution, 0);
  return { probability: sigmoid(logOdds), logOdds: Math.round(logOdds * 10000) / 10000, contributions };
}

/** The area under the ROC curve: the chance a traded protocol scores above a pre-token one. */
export function auc(scores: number[], labels: number[]): number {
  const pos = scores.filter((_, i) => labels[i] === 1);
  const neg = scores.filter((_, i) => labels[i] === 0);
  if (pos.length === 0 || neg.length === 0) return 0.5;
  let wins = 0;
  for (const a of pos) {
    for (const b of neg) {
      if (a > b) wins += 1;
      else if (a === b) wins += 0.5;
    }
  }
  return wins / (pos.length * neg.length);
}

/** A deterministic shuffle: a linear congruential generator with a fixed seed. */
function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  const next = (): number => {
    s = (1103515245 * s + 12345) % 2147483648;
    return s / 2147483648;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** The labeled set: traded protocols against pre-token ones, in snapshot order. */
export function labeledProtocols(snapshot: Snapshot): Labeled[] {
  const out: Labeled[] = [];
  for (const p of snapshot.protocols) {
    if (p.mcap_usd !== null && p.mcap_usd > 0) out.push({ p, y: 1 });
    else if (isPreToken(p)) out.push({ p, y: 0 });
  }
  return out;
}

/**
 * The likelihood model's two hold-outs, both fitted on a subset and
 * scored on the rest: a random 80/20 split (seeded, so it repeats) and a
 * walk-forward split by listing date (listed before 2025-06-01 trains,
 * listed on or after it tests). Each returns its AUC.
 */
export function validateLikelihood(labeled: Labeled[], asOf: string): { random_auc: number; walk_forward_auc: number; random_n: number; walk_forward_n: number } {
  const shuffledAll = shuffled(labeled, 20261114);
  const cut = Math.floor(shuffledAll.length * 0.8);
  const train = shuffledAll.slice(0, cut);
  const test = shuffledAll.slice(cut);
  const fit = fitLikelihood(train, asOf);
  const randomAuc = auc(
    test.map((l) => likelihood(l.p, asOf, fit).probability),
    test.map((l) => l.y),
  );
  const wfTrain = labeled.filter((l) => l.p.listed_at !== null && l.p.listed_at < '2025-06-01');
  const wfTest = labeled.filter((l) => l.p.listed_at !== null && l.p.listed_at >= '2025-06-01');
  const wfFit = fitLikelihood(wfTrain, asOf);
  const walkForwardAuc = auc(
    wfTest.map((l) => likelihood(l.p, asOf, wfFit).probability),
    wfTest.map((l) => l.y),
  );
  return { random_auc: Math.round(randomAuc * 1000) / 1000, walk_forward_auc: Math.round(walkForwardAuc * 1000) / 1000, random_n: test.length, walk_forward_n: wfTest.length };
}

// ------------------------------------------------------------------ implied value

/** One protocol's implied value with every factor the page shows. */
export interface ImpliedBreakdown {
  fitted_mcap_usd: number;
  category_adjustment_dex: number;
  fdv_usd: number;
  probability: number;
  log_odds: number;
  contributions: { feature: string; value: number; contribution: number }[];
  launch_float: number;
  implied_value_usd: number;
}

/**
 * Implied value = fitted market cap / comparables' circulating share
 * (a fully diluted value) x P(issues) x the launch float. The division
 * and the float are the page's stated assumptions, not fitted numbers.
 */
export function impliedValue(p: SnapshotProtocol, asOf: string, fit: ComparablesFit, like: LikelihoodFit): ImpliedBreakdown {
  const fitted = fittedMcap(p, fit);
  const adj = fit.adjustments[p.category ?? 'Other'] ?? 0;
  const fdv = fitted / ASSUMPTIONS.comparables_circulating_share;
  const { probability, logOdds, contributions } = likelihood(p, asOf, like);
  const implied = Math.max(1, Math.round(fdv * probability * ASSUMPTIONS.launch_circulating_share));
  return {
    fitted_mcap_usd: Math.round(fitted),
    category_adjustment_dex: Math.round(adj * 10000) / 10000,
    fdv_usd: Math.round(fdv),
    probability: Math.round(probability * 10000) / 10000,
    log_odds: logOdds,
    contributions,
    launch_float: ASSUMPTIONS.launch_circulating_share,
    implied_value_usd: implied,
  };
}

// ------------------------------------------------------------------ farm plans

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** How much capital one farm position needs, from the protocol's own TVL. */
export function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The category's one action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** The category's second qualifying action: a different touch on the same protocol. */
function secondActionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  const half = Math.max(10, Math.round(capital / 2));
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Borrow $${half} against the deposit on ${name} and repay it within the week.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Swap $${half} through ${name}'s main pool on ${chain} and add the receipt to a second pool.`;
  if (c.includes('bridge')) return `Bridge a second, smaller amount of $${half} back to the origin chain through ${name}.`;
  if (c.includes('staking') || c.includes('restak')) return `Delegate a second small stake of $${half} through ${name} and keep both receipts.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Close the hedge on ${name} and open one small position in the opposite direction.`;
  if (c.includes('prediction')) return `Settle the first market on ${name} and place a second small position.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${half} into a second ${name} vault with a different strategy.`;
  if (c.includes('stable')) return `Swap half the position into the paired stable asset on ${chain} and back through ${name}.`;
  if (c.includes('rwa')) return `Subscribe to the next issuance window of ${name} with $${half}.`;
  if (c.includes('insurance')) return `Open a second, smaller cover of $${half} on a different risk through ${name}.`;
  return `Make a second deposit of $${half} into ${name} on ${chain} and keep both positions open.`;
}

/** The farm's gas bill: first transaction, setup, and one weekly action for the hold. */
export function gasCostUsd(holdDays: number, capital: number): number {
  const setup = capital >= 150 ? 8 : 4;
  return Math.round((3 + setup + 2 * Math.ceil(holdDays / 7)) * 100) / 100;
}

/** The opportunity cost of the capital: the risk-free yield it would have earned over the hold. */
export function opportunityCostUsd(capital: number, holdDays: number): number {
  return Math.round(capital * ASSUMPTIONS.risk_free_annual * (holdDays / 365) * 100) / 100;
}

/**
 * A farmer's expected airdrop value, under the page's stated
 * assumptions: about 5% of the token's implied value reaches farmers,
 * split across about one farmer per $1,000 of the protocol's TVL.
 * `farmerCapitalUsd` is the TVL per farmer: double it and the pool is
 * half the size, which is how the verdict's sensitivity is computed.
 */
export function expectedAirdropUsd(probability: number, impliedValueUsd: number, tvlUsd: number, farmerCapitalUsd: number = ASSUMPTIONS.farmer_capital_usd): number {
  const farmers = Math.max(1, tvlUsd / farmerCapitalUsd);
  return Math.round(((probability * impliedValueUsd * ASSUMPTIONS.farmer_pool_share) / farmers) * 100) / 100;
}

/** The farm verdict: FARM when the expected airdrop beats the risk-free yield on the same capital. */
export interface FarmVerdict {
  verdict: 'FARM' | 'SKIP';
  expected_airdrop_usd: number;
  gas_usd: number;
  opportunity_cost_usd: number;
  risk_free_yield_pct: number;
  expected_return_pct: number;
  /** The verdict if the farmer pool were half the size (one farmer per $2,000 of TVL). */
  half_pool_verdict: 'FARM' | 'SKIP';
  /** The expected airdrop per farmer if the pool were half the size. */
  half_pool_expected_airdrop_usd: number;
  /** The expected return if the pool were half the size, in per cent of the capital. */
  half_pool_expected_return_pct: number;
}

export function farmVerdict(p: SnapshotProtocol, age: number | null, breakdown: ImpliedBreakdown): FarmVerdict {
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasCostUsd(hold, capital);
  const opp = opportunityCostUsd(capital, hold);
  const ev = expectedAirdropUsd(breakdown.probability, breakdown.implied_value_usd, p.tvl_usd);
  // The sensitivity: the same expected airdrop with half the farmer pool
  // (one farmer per $2,000 of TVL instead of $1,000). The top rows are
  // SKIP because their TVL dilutes the pool; this shows whether the SKIP
  // is close to the line or firm.
  const halfEv = expectedAirdropUsd(breakdown.probability, breakdown.implied_value_usd, p.tvl_usd, 2 * ASSUMPTIONS.farmer_capital_usd);
  const riskFreePct = Math.round(ASSUMPTIONS.risk_free_annual * (hold / 365) * 10000) / 100;
  const expectedPct = Math.round((ev / capital) * 10000) / 100;
  const halfPct = Math.round((halfEv / capital) * 10000) / 100;
  const beatsRiskFree = (value: number): boolean => value / capital > ASSUMPTIONS.risk_free_annual * (hold / 365);
  return {
    verdict: beatsRiskFree(ev) ? 'FARM' : 'SKIP',
    expected_airdrop_usd: ev,
    gas_usd: gas,
    opportunity_cost_usd: opp,
    risk_free_yield_pct: riskFreePct,
    expected_return_pct: expectedPct,
    half_pool_verdict: beatsRiskFree(halfEv) ? 'FARM' : 'SKIP',
    half_pool_expected_airdrop_usd: halfEv,
    half_pool_expected_return_pct: halfPct,
  };
}

/**
 * A protocol's farm plan: seven steps, each an action with a cost and a
 * time. The plan is derived from the protocol's own record (category,
 * chains, TVL, age), never from a hand-written list of names.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const action = actionFor(p, capital, chain);
  const second = secondActionFor(p, capital, chain);
  return [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: action,
      cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: second,
      cost: `about $${capital >= 150 ? 4 : 2} of gas`,
      time: '10 minutes',
    },
    {
      text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`,
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}

// ------------------------------------------------------------------ the board

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: ImpliedBreakdown;
  verdict: FarmVerdict;
  farm_steps: string[];
}

/** The dashboard's compact view of one row, with the farm plan derived in the page. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  fitted_mcap_usd: number;
  category_adjustment_dex: number;
  fdv_usd: number;
  probability: number;
  log_odds: number;
  contributions: { feature: string; value: number; contribution: number }[];
  verdict: FarmVerdict;
  capital_usd: number;
  hold_days: number;
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

/** The validation the program ran on the snapshot, reported on the dashboard. */
export interface Validation {
  comparables_n: number;
  comparables_cv_median_factor: number;
  comparables_cv_median_factor_global: number;
  likelihood_random_auc: number;
  likelihood_walk_forward_auc: number;
  likelihood_n: number;
  likelihood_positives: number;
}

/** Everything the dashboard needs: the board, the live set, and the model it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist: string[];
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  farm_count: number;
  validation: Validation;
  comparables: { intercept: number; slope: number; adjustments: Record<string, number> };
  likelihood: { weights: number[]; means: number[]; sds: number[] };
  assumptions: typeof ASSUMPTIONS;
  rows: RadarRow[];
  live: LiveRow[];
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot, fit: ComparablesFit, like: LikelihoodFit): BoardRow[] {
  const chosen = boardProtocols(snapshot);
  const scored = chosen.map((p) => {
    const breakdown = impliedValue(p, snapshot.as_of, fit, like);
    const age = ageDays(snapshot.as_of, p.listed_at);
    return { p, breakdown, age, verdict: farmVerdict(p, age, breakdown) };
  });
  scored.sort((a, b) => b.breakdown.implied_value_usd - a.breakdown.implied_value_usd || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.age,
    implied_value_usd: s.breakdown.implied_value_usd,
    model: s.breakdown,
    verdict: s.verdict,
    farm_steps: farmSteps(s.p, s.age).map(stepText),
  }));
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** A board row's compact form for data.js, with the farm plan derived in the page. */
export function radarRow(row: BoardRow): RadarRow {
  const age = row.age_days;
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    fitted_mcap_usd: row.model.fitted_mcap_usd,
    category_adjustment_dex: row.model.category_adjustment_dex,
    fdv_usd: row.model.fdv_usd,
    probability: row.model.probability,
    log_odds: row.model.log_odds,
    contributions: row.model.contributions,
    verdict: row.verdict,
    capital_usd: capitalFor({ tvl_usd: row.tvl_usd } as SnapshotProtocol),
    hold_days: holdDaysFor(age),
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const traded = tradedProtocols(snapshot);
  const fit = fitComparables(traded);
  const labeled = labeledProtocols(snapshot);
  const like = fitLikelihood(labeled, snapshot.as_of);
  const validation = validateLikelihood(labeled, snapshot.as_of);
  const board = buildBoard(snapshot, fit, like);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist: [...snapshot.watchlist].sort(),
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    farm_count: board.filter((r) => r.verdict.verdict === 'FARM').length,
    validation: {
      comparables_n: fit.n,
      comparables_cv_median_factor: round4(10 ** fit.cv_median_abs_log_err),
      comparables_cv_median_factor_global: round4(10 ** fit.cv_median_abs_log_err_global),
      likelihood_random_auc: validation.random_auc,
      likelihood_walk_forward_auc: validation.walk_forward_auc,
      likelihood_n: like.n,
      likelihood_positives: like.positives,
    },
    comparables: { intercept: round4(fit.intercept), slope: round4(fit.slope), adjustments: fit.adjustments },
    likelihood: { weights: like.weights.map(round4), means: like.means.map(round4), sds: like.sds.map(round4) },
    assumptions: ASSUMPTIONS,
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
