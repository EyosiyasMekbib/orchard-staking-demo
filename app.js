import { BrowserProvider, Contract, JsonRpcProvider, isAddress, toQuantity } from "./vendor/ethers.min.js";
import * as calc from "./calc.js";

const REFRESH_MS = 8_000;
const FAUCET_TOKENS = 1_000n;

const POOL_ABI = [
  "function stakingToken() view returns (address)",
  "function rewardsToken() view returns (address)",
  "function totalStaked() view returns (uint256)",
  "function rewardRate() view returns (uint256)",
  "function rewardsDuration() view returns (uint256)",
  "function periodFinish() view returns (uint256)",
  "function lastTimeRewardApplicable() view returns (uint256)",
  "function paused() view returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function earned(address) view returns (uint256)",
  "function stake(uint256)",
  "function withdraw(uint256)",
  "function claimReward()",
  "function exit()",
  "error InsufficientStake(uint256 requested, uint256 available)",
  "error EnforcedPause()",
  "error ZeroAmount()",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
];
const TOKEN_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  // No return value declared: some older tokens, such as USDT, return nothing.
  "function approve(address, uint256)",
  "function mint(address, uint256)",
];

const $ = (id) => document.getElementById(id);
const config = window.STAKING_CONFIG ?? {};
const brand = config.brandName || "Orchard";
const configured = isAddress(config.stakingAddress ?? "") && Boolean(config.rpcUrl) && Number(config.chainId) > 0;

const state = {
  tokens: null, // { stake, reward, same }
  pool: null, // last pool read
  user: null, // last read for the connected account
  account: null,
  tab: "stake",
  busy: false,
  offline: false,
  noWallet: false,
  clockOffset: null, // chain time minus this computer's time, in milliseconds
};
let readProvider, pool, stakeToken, rewardToken;
let switchingChain = false;
let connecting = false;
let refreshNumber = 0;

// ---------- Time ----------

/** Chain time, so a wrong computer clock cannot distort the rewards figure. */
const chainNowMs = () => BigInt(Date.now()) + (state.clockOffset ?? 0n);
const chainNow = () => chainNowMs() / 1_000n;

function syncClock(chainTime) {
  const offset = chainTime * 1_000n - BigInt(Date.now());
  if (state.clockOffset === null || offset > state.clockOffset) state.clockOffset = offset;
}

// ---------- Wallet discovery ----------

const announced = [];
window.addEventListener("eip6963:announceProvider", ({ detail }) => announced.push(detail));
window.dispatchEvent(new Event("eip6963:requestProvider"));

/** MetaMask if it is installed, otherwise whichever wallet is there. */
function wallet() {
  const metaMask = announced.find((d) => d.info?.rdns === "io.metamask");
  return metaMask?.provider ?? window.ethereum ?? announced[0]?.provider ?? null;
}

async function ensureChain(w) {
  const chainId = toQuantity(config.chainId);
  if ((await w.request({ method: "eth_chainId" })).toLowerCase() === chainId) return;
  switchingChain = true;
  try {
    try {
      await w.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
    } catch (error) {
      const code = error?.data?.originalError?.code ?? error?.code;
      if (code !== 4902) throw error;
      await w.request({
        method: "wallet_addEthereumChain",
        params: [{
          chainId,
          chainName: config.chainName,
          rpcUrls: [config.rpcUrl],
          nativeCurrency: { name: config.nativeSymbol, symbol: config.nativeSymbol, decimals: 18 },
          ...(config.explorerUrl ? { blockExplorerUrls: [config.explorerUrl] } : {}),
        }],
      });
    }
    if ((await w.request({ method: "eth_chainId" })).toLowerCase() !== chainId) {
      throw new Error(`Switch your wallet to ${config.chainName} and try again`);
    }
  } finally {
    // Wallets may report the change slightly late; that event is ours, so do not reload for it.
    setTimeout(() => { switchingChain = false; }, 1_000);
  }
}

function watchWallet(w) {
  w.on?.("accountsChanged", (accounts) => {
    const next = accounts[0]?.toLowerCase() ?? null;
    if (!connecting && next !== state.account) location.reload();
  });
  w.on?.("chainChanged", () => {
    if (!switchingChain) location.reload();
  });
}

// ---------- Reads ----------

async function loadTokens() {
  const [stakeAddress, rewardAddress] = await Promise.all([pool.stakingToken(), pool.rewardsToken()]);
  stakeToken = new Contract(stakeAddress, TOKEN_ABI, readProvider);
  rewardToken = new Contract(rewardAddress, TOKEN_ABI, readProvider);
  const describe = async (token) => {
    const [symbol, decimals] = await Promise.all([token.symbol(), token.decimals()]);
    return { symbol, decimals: Number(decimals) };
  };
  const [stake, reward] = await Promise.all([describe(stakeToken), describe(rewardToken)]);
  state.tokens = { stake, reward, same: stakeAddress === rewardAddress };
}

async function refresh() {
  if (!configured) return;
  const number = ++refreshNumber;
  const account = state.account;
  try {
    if (!state.tokens) await loadTokens();
    const [block, totalStaked, rewardRate, rewardsDuration, periodFinish, rewardTime, paused, user] = await Promise.all([
      readProvider.getBlock("latest"),
      pool.totalStaked(), pool.rewardRate(), pool.rewardsDuration(), pool.periodFinish(),
      pool.lastTimeRewardApplicable(), pool.paused(),
      account && Promise.all([stakeToken.balanceOf(account), pool.balanceOf(account), pool.earned(account)]),
    ]);
    if (number !== refreshNumber) return; // a newer read is on its way
    const blockTime = BigInt(block.timestamp);
    syncClock(blockTime > rewardTime ? blockTime : rewardTime);
    state.pool = { totalStaked, rewardRate, rewardsDuration, periodFinish, rewardTime, paused };
    state.user = user ? { balance: user[0], staked: user[1], earned: user[2] } : null;
    state.offline = false;
  } catch (error) {
    if (number !== refreshNumber) return;
    console.warn("Could not read the pool", error);
    state.offline = true;
  }
  render();
}

// ---------- Rendering ----------

/** A figure with its symbol in a <small>. Text nodes only: token symbols are untrusted. */
function setFigure(element, text, symbol) {
  const unit = document.createElement("small");
  unit.textContent = symbol;
  // The two large figures space their unit with a margin; the stat tiles need a real space.
  const gap = element.classList.contains("value") ? " " : "";
  element.replaceChildren(text + (symbol ? gap : ""), ...(symbol ? [unit] : []));
}

const formatDate = (seconds) =>
  new Date(Number(seconds) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

const currentEarned = () =>
  calc.liveEarned({ ...state.pool, ...state.user, earnedAt: state.pool.rewardTime, nowMs: chainNowMs() });

const available = () => (state.user ? (state.tab === "stake" ? state.user.balance : state.user.staked) : null);

function currentAmount() {
  if (!state.tokens) return { amount: null, error: "" };
  return calc.checkAmount($("amount").value, { ...state.tokens.stake, available: available() });
}

function render() {
  renderNotice();
  if (state.tokens && state.pool) {
    renderPosition();
    renderPool();
    renderTicking();
  }
  renderTrade();
}

function renderNotice() {
  const messages = [];
  if (!configured) messages.push("Staking is not set up yet. Deploy the contract to fill in config.js.");
  else if (state.offline) messages.push(`Cannot reach ${config.chainName} right now. Figures may be out of date.`);
  if (state.noWallet) messages.push("No wallet found. Install MetaMask, then reload this page.");
  if (state.pool?.paused) messages.push("New stakes are paused. Withdrawals and claims still work.");
  const text = messages.join(" ");
  if ($("notice").textContent !== text) $("notice").textContent = text;
  $("notice").style.display = text ? "block" : "none";
}

function renderPosition() {
  const { stake } = state.tokens;
  const { user, pool: p } = state;
  setFigure($("stakedBig"), user ? calc.formatAmount(user.staked, stake.decimals) : "0", stake.symbol);
  $("walletBal").textContent = user ? `${calc.formatAmount(user.balance, stake.decimals)} ${stake.symbol}` : "-";
  $("share").textContent = user ? calc.shareText(user.staked, p.totalStaked) : "-";
}

function renderPool() {
  const { stake, reward, same } = state.tokens;
  const { totalStaked, rewardRate, periodFinish } = state.pool;
  const rate = chainNow() < periodFinish ? rewardRate : 0n;
  setFigure($("totalStaked"), calc.formatAmount(totalStaked, stake.decimals), stake.symbol);
  if (same && totalStaked > 0n) {
    $("rateLabel").textContent = "Current APR";
    setFigure($("rate"), calc.aprText(rate, totalStaked), "");
  } else {
    $("rateLabel").textContent = "Rewards per day, whole pool";
    setFigure($("rate"), calc.formatAmount(rate * 86_400n, reward.decimals), reward.symbol);
  }
}

/** Everything that moves with time. Runs once a second. */
function renderTicking() {
  const { reward } = state.tokens;
  const now = chainNow();

  const earned = state.user ? currentEarned() : null;
  if (earned === null) $("earned").textContent = "-";
  else setFigure($("earned"), calc.formatFixed(earned, reward.decimals, 6), reward.symbol);
  $("growth").textContent = state.user
    ? calc.growthText({ ...state.pool, ...reward, staked: state.user.staked, now })
    : "Connect your wallet to see your rewards";
  $("claim").disabled = state.busy || !earned;
  $("exit").disabled = state.busy || !state.user?.staked;

  setFigure($("rewardsLeft"), calc.formatAmount(calc.rewardsLeft({ ...state.pool, now }), reward.decimals), reward.symbol);

  const period = calc.periodInfo({ ...state.pool, now });
  const end = formatDate(state.pool.periodFinish);
  const summary = {
    none: "Not started",
    active: `Day ${period.day} of ${period.totalDays}, ends ${end}`,
    ended: `Ended ${end}`,
  }[period.state];
  $("periodSummary").textContent = summary;
  $("periodBar").setAttribute("aria-label", summary);
  $("periodFill").style.width = `${period.percent}%`;
  $("periodStart").textContent = period.state === "none" ? "-" : formatDate(period.start);
  $("periodEnd").textContent = period.state === "none" ? "-" : end;
}

function renderTrade() {
  const staking = state.tab === "stake";
  $("tabStake").setAttribute("aria-pressed", String(staking));
  $("tabWithdraw").setAttribute("aria-pressed", String(!staking));
  $("availableLabel").textContent = staking ? "In wallet" : "Staked";
  $("submit").textContent = staking ? "Stake" : "Withdraw";
  $("finePrint").textContent = staking
    ? "The first stake asks for two wallet confirmations: approve, then stake."
    : "Withdrawing keeps your earned rewards. Claim them whenever you like.";

  const max = available();
  const { amount, error } = currentAmount();
  const stake = state.tokens?.stake;
  $("amountSymbol").textContent = stake?.symbol ?? "";
  $("available").textContent = max === null ? "-" : `${calc.formatAmount(max, stake.decimals)} ${stake.symbol}`;
  if ($("amountError").textContent !== error) $("amountError").textContent = error;
  $("amount").setAttribute("aria-invalid", String(Boolean(error)));
  $("max").disabled = state.busy || !max;

  if (amount === null) {
    $("stakedAfter").textContent = "-";
    $("shareAfter").textContent = "-";
  } else {
    const change = staking ? amount : -amount;
    const staked = state.user.staked + change;
    const total = state.pool.totalStaked + change;
    $("stakedAfter").textContent = `${calc.formatAmount(staked, stake.decimals)} ${stake.symbol}`;
    $("shareAfter").textContent = total === 0n ? "Pool empty" : calc.shareText(staked, total);
  }
  $("submit").disabled = state.busy || amount === null || (staking && state.pool.paused);
  $("faucet").disabled = state.busy || !state.user;
  $("disconnect").disabled = state.busy;
}

function setStatus(text, hash) {
  $("status").replaceChildren(text);
  if (hash && config.explorerUrl) {
    const link = document.createElement("a");
    link.href = `${config.explorerUrl.replace(/\/$/, "")}/tx/${hash}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "View transaction";
    $("status").append(" ", link);
  }
}

// ---------- Transactions ----------

function reason(error) {
  const code = error?.info?.error?.code ?? error?.error?.code ?? error?.code;
  if (code === 4001 || code === "ACTION_REJECTED") return "you cancelled it in your wallet";
  if (code === -32002) return "your wallet already has a request open";
  if (code === "INSUFFICIENT_FUNDS") return `not enough ${config.nativeSymbol} to pay the network fee`;
  if (code === "TRANSACTION_REPLACED") return "the transaction was cancelled in your wallet";
  const known = {
    EnforcedPause: "new stakes are paused",
    InsufficientStake: "that is more than you have staked",
    ERC20InsufficientBalance: "there are not enough tokens in your wallet",
    ERC20InsufficientAllowance: "the approved amount was too low",
  }[error?.revert?.name];
  if (known) return known;
  return error?.reason || error?.shortMessage || error?.message || "unknown error";
}

/** Waits for a transaction, including one the user sped up from their wallet. */
async function confirmed(tx) {
  let receipt;
  try {
    receipt = await tx.wait();
  } catch (error) {
    if (error.code !== "TRANSACTION_REPLACED" || error.cancelled || error.receipt?.status !== 1) throw error;
    receipt = error.receipt;
  }
  // Our own RPC may be a block behind the wallet's. Let it catch up so the figures are fresh.
  for (let i = 0; i < 10 && (await readProvider.getBlockNumber()) < receipt.blockNumber; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return receipt;
}

/** Runs one labelled action. `steps` receives a signer and a `send(label, contractCall)` helper. */
async function run(label, steps) {
  if (state.busy || !state.account) return false;
  state.busy = true;
  render();
  let hash;
  const send = async (name, call) => {
    setStatus(`${name}: confirm in your wallet`);
    const tx = await call();
    hash = tx.hash;
    setStatus(`${name}: waiting for confirmation`, hash);
    await confirmed(tx);
  };
  try {
    const w = wallet();
    await ensureChain(w);
    const signer = await new BrowserProvider(w).getSigner(state.account);
    await steps(signer, send);
    await refresh(); // figures first, so "done" never sits beside old numbers
    setStatus(`${label}: done`, hash);
    return true;
  } catch (error) {
    console.warn(`${label} failed`, error);
    setStatus(`${label} failed: ${reason(error)}`, hash);
    await refresh();
    return false;
  } finally {
    state.busy = false;
    render();
  }
}

async function approve(signer, send, amount) {
  const token = stakeToken.connect(signer);
  const allowance = await stakeToken.allowance(state.account, config.stakingAddress);
  if (allowance >= amount) return;
  if (allowance > 0n) {
    // Tokens such as USDT refuse to change a non-zero approval until it is reset.
    const direct = await token.approve.staticCall(config.stakingAddress, amount).then(() => true, () => false);
    if (!direct) await send("Reset approval", () => token.approve(config.stakingAddress, 0n));
  }
  await send("Approve", () => token.approve(config.stakingAddress, amount));
}

async function submit() {
  const { amount } = currentAmount();
  if (amount === null) return;
  const staking = state.tab === "stake";
  const ok = await run(staking ? "Stake" : "Withdraw", async (signer, send) => {
    if (staking) await approve(signer, send, amount);
    const target = pool.connect(signer);
    await send(staking ? "Stake" : "Withdraw", () => (staking ? target.stake(amount) : target.withdraw(amount)));
  });
  if (ok) {
    $("amount").value = "";
    renderTrade();
  }
}

// ---------- Connecting ----------

async function useAccount(account) {
  state.account = account.toLowerCase();
  $("connect").textContent = `${account.slice(0, 6)}…${account.slice(-4)}`;
  $("connect").title = account;
  $("connect").classList.add("connected");
  $("disconnect").hidden = false;
  await refresh();
}

// Some wallets keep their permission after a disconnect. This stops the page using it again
// until the user presses Connect. Storage can be blocked, which only loses the reminder.
const DISCONNECTED_KEY = "staking.disconnected";
function rememberDisconnect(value) {
  try {
    if (value) localStorage.setItem(DISCONNECTED_KEY, "1");
    else localStorage.removeItem(DISCONNECTED_KEY);
  } catch { /* storage blocked */ }
}
function wasDisconnected() {
  try { return localStorage.getItem(DISCONNECTED_KEY) === "1"; } catch { return false; }
}

async function disconnect() {
  if (state.busy || !state.account) return;
  rememberDisconnect(true);
  state.account = null; // before revoking, so the wallet's own event does not reload the page
  state.user = null;
  $("amount").value = "";
  $("connect").textContent = "Connect wallet";
  $("connect").removeAttribute("title");
  $("connect").classList.remove("connected");
  $("disconnect").hidden = true;
  $("connect").focus();
  setStatus("Wallet disconnected");
  const refreshed = refresh(); // also discards any read still running for the old account
  render();
  await wallet()?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
  await refreshed;
}

async function connect() {
  const w = wallet();
  if (!w) {
    state.noWallet = true;
    return renderNotice();
  }
  if (state.account || connecting) return;
  connecting = true;
  $("connect").disabled = true;
  try {
    const [account] = await w.request({ method: "eth_requestAccounts" });
    if (!account) return;
    await ensureChain(w);
    setStatus("");
    rememberDisconnect(false);
    await useAccount(account);
  } catch (error) {
    setStatus(`Connect failed: ${reason(error)}`);
  } finally {
    connecting = false;
    $("connect").disabled = false;
  }
}

function selectTab(tab) {
  state.tab = tab;
  $("amount").value = "";
  renderTrade();
}

async function start() {
  document.title = `${brand} staking`;
  $("brand").textContent = brand;
  $("network").textContent = config.chainName || "Not configured";
  $("feeNote").textContent = config.nativeSymbol ? `Paid in ${config.nativeSymbol}` : "-";
  $("faucet").hidden = !config.demoFaucet;

  $("connect").addEventListener("click", connect);
  $("disconnect").addEventListener("click", disconnect);
  $("tabStake").addEventListener("click", () => selectTab("stake"));
  $("tabWithdraw").addEventListener("click", () => selectTab("withdraw"));
  $("amount").addEventListener("input", renderTrade);
  $("amount").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !$("submit").disabled) submit();
  });
  $("max").addEventListener("click", () => {
    $("amount").value = calc.toInput(available(), state.tokens.stake.decimals);
    renderTrade();
  });
  $("submit").addEventListener("click", submit);
  $("claim").addEventListener("click", () =>
    run("Claim", (signer, send) => send("Claim", () => pool.connect(signer).claimReward())));
  $("exit").addEventListener("click", () =>
    run("Withdraw all", (signer, send) => send("Withdraw all", () => pool.connect(signer).exit())));
  $("faucet").addEventListener("click", () =>
    run("Get demo tokens", (signer, send) => send("Get demo tokens", () =>
      stakeToken.connect(signer).mint(state.account, FAUCET_TOKENS * 10n ** BigInt(state.tokens.stake.decimals)))));

  if (!configured) {
    $("connect").disabled = true;
    return render();
  }
  readProvider = new JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true, cacheTimeout: -1 });
  pool = new Contract(config.stakingAddress, POOL_ABI, readProvider);
  if (config.explorerUrl) {
    const link = document.createElement("a");
    link.href = `${config.explorerUrl.replace(/\/$/, "")}/address/${config.stakingAddress}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = config.stakingAddress;
    $("contractLink").replaceChildren("Contract ", link);
  } else {
    $("contractLink").textContent = `Contract ${config.stakingAddress}`;
  }

  await refresh();
  setInterval(() => { if (!document.hidden && !state.busy) refresh(); }, REFRESH_MS);
  setInterval(() => { if (state.tokens && state.pool) renderTicking(); }, 1_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  const w = wallet();
  state.noWallet = !w;
  renderNotice();
  if (w) watchWallet(w);
  if (w && !wasDisconnected()) {
    // Restores an earlier connection without opening the wallet.
    const [account] = await w.request({ method: "eth_accounts" }).catch(() => []);
    if (account && !state.account) await useAccount(account);
  }
}

start();
