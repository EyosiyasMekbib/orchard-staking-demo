// Pure calculations and formatting. No DOM and no network, so every rule here is unit tested.
// Token amounts are BigInt in the token's smallest unit. Balances always round down.

const DAY = 86_400n;
const YEAR = 31_536_000n;

const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);

function split(value, decimals) {
  const base = 10n ** BigInt(decimals);
  return [String(value / base), String(value % base).padStart(decimals, "0").slice(0, decimals)];
}

/** Text to units: { value }, { empty: true } or { invalid: true }. */
export function parseAmount(text, decimals) {
  const clean = text.trim();
  if (clean === "") return { empty: true };
  const match = /^(\d*)(?:\.(\d*))?$/.exec(clean);
  if (!match) return { invalid: true };
  const [, whole, fraction = ""] = match;
  if ((whole === "" && fraction === "") || fraction.length > decimals) return { invalid: true };
  return { value: BigInt(whole + fraction.padEnd(decimals, "0")) };
}

/** Units to exact, ungrouped text for the amount field. */
export function toInput(value, decimals) {
  const [whole, fraction] = split(value, decimals);
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}

export function formatAmount(value, decimals, places = 4) {
  const [whole, fraction] = split(value, decimals);
  const shown = fraction.slice(0, places).replace(/0+$/, "");
  if (value > 0n && whole === "0" && shown === "") return `<0.${"0".repeat(places - 1)}1`;
  return shown ? `${group(whole)}.${shown}` : group(whole);
}

export function formatFixed(value, decimals, places) {
  const [whole, fraction] = split(value, decimals);
  return `${group(whole)}.${fraction.slice(0, places).padEnd(places, "0")}`;
}

/** An approximate rate: rounded to three significant digits below one, otherwise the normal format. */
export function formatRate(value, decimals) {
  const [whole, fraction] = split(value, decimals);
  if (whole !== "0" || value === 0n) return formatAmount(value, decimals);
  const keep = Math.min(fraction.search(/[1-9]/) + 3, decimals);
  const step = 10n ** BigInt(decimals - keep);
  return toInput(((value + step / 2n) / step) * step, decimals);
}

function percentText(basisPoints) {
  const fraction = String(basisPoints % 100n).padStart(2, "0").replace(/0+$/, "");
  return `${group(String(basisPoints / 100n))}${fraction ? `.${fraction}` : ""}%`;
}

export function shareText(staked, totalStaked) {
  if (totalStaked === 0n) return "-";
  if (staked === 0n) return "0%";
  const basisPoints = (staked * 10_000n) / totalStaked;
  return basisPoints === 0n ? "<0.01%" : percentText(basisPoints);
}

export function aprText(rewardRate, totalStaked) {
  return percentText((rewardRate * YEAR * 10_000n) / totalStaked);
}

export function periodInfo({ now, periodFinish, rewardsDuration }) {
  if (periodFinish === 0n) return { state: "none", percent: 0 };
  const start = periodFinish - rewardsDuration;
  const elapsed = min(max(now - start, 0n), rewardsDuration);
  const totalDays = (rewardsDuration + DAY - 1n) / DAY;
  return {
    state: now < periodFinish ? "active" : "ended",
    percent: Number((elapsed * 10_000n) / rewardsDuration) / 100,
    start,
    day: min(elapsed / DAY + 1n, totalDays),
    totalDays,
  };
}

/**
 * Earned figure between chain reads. `earnedAt` is the chain time `earned` was calculated for.
 * Works in milliseconds so the figure moves on every one-second tick.
 */
export function liveEarned({ earned, earnedAt, nowMs, periodFinish, rewardRate, staked, totalStaked }) {
  if (totalStaked === 0n) return earned;
  const elapsedMs = max(min(nowMs, periodFinish * 1_000n) - earnedAt * 1_000n, 0n);
  return earned + (rewardRate * staked * elapsedMs) / (totalStaked * 1_000n);
}

export function rewardsLeft({ rewardRate, periodFinish, now }) {
  return rewardRate * max(periodFinish - now, 0n);
}

export function growthText({ staked, totalStaked, rewardRate, now, periodFinish, decimals, symbol }) {
  if (staked === 0n) return "Stake to start earning";
  if (now >= periodFinish || rewardRate === 0n) return "No rewards are being paid right now";
  const perSecond = (rewardRate * staked) / totalStaked;
  if (perSecond > 0n) return `Growing by about ${formatRate(perSecond, decimals)} ${symbol} every second`;
  const perDay = (rewardRate * staked * DAY) / totalStaked;
  return `Growing by about ${formatRate(perDay, decimals)} ${symbol} every day`;
}

/** Validates the amount field. `available` is null until a wallet is connected. */
export function checkAmount(text, { decimals, available, symbol }) {
  const parsed = parseAmount(text, decimals);
  if (parsed.invalid) return { amount: null, error: "That amount is not a valid number." };
  if (parsed.empty || parsed.value === 0n || available === null) return { amount: null, error: "" };
  if (parsed.value > available) {
    return { amount: null, error: `That is more than your ${formatAmount(available, decimals)} ${symbol}.` };
  }
  return { amount: parsed.value, error: "" };
}
