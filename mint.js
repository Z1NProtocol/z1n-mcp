// Z1N Key mint helpers.
//
// Reads IssuanceController on Polygon and builds an unsigned mintPublic()
// transaction. mintPublic() mints to msg.sender, requires msg.value >=
// currentPrice(), and refunds any excess. The price steps up at an epoch
// boundary, so the recommended value adds a fixed 0.05 POL margin.
//
// This module never signs, broadcasts, or accepts a private key.

import {
  Contract,
  Interface,
  JsonRpcProvider,
  getAddress,
  isAddress
} from "ethers";
import { CHAIN_ID, CONTRACTS } from "./encode.js";

export const DEFAULT_POLYGON_RPC = "https://polygon-bor-rpc.publicnode.com";

// 0.05 POL. Two epoch steps are 0.042 POL today (0.021 each), so this
// covers a boundary crossed while the transaction is in flight.
export const SAFETY_MARGIN_WEI = 50_000_000_000_000_000n;

// A mintPublic() simulation on Polygon is about 900_000 gas. Used only
// when eth_estimateGas reverts (paused, cap, or a node that will not
// simulate a payable call).
export const FALLBACK_MINT_GAS = 1_000_000n;

const DUMMY_FROM = "0x0000000000000000000000000000000000000001";
const MAX_TOKEN_IDS = 8;

const ISSUANCE_ABI = [
  "function currentPrice() view returns (uint256)",
  "function calculatePrice(uint256 epoch) pure returns (uint256)",
  "function mintStatus() view returns (uint256 canMint, uint256 price, uint256 epoch)",
  "function mintPaused() view returns (bool)",
  "function mintedByAddress(address) view returns (uint256)",
  "function remainingForAddress(address) view returns (uint256)",
  "function MAX_PER_ADDRESS() view returns (uint256)",
  "function mintPublic() payable"
];

const KEY_ABI = [
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function isSoulbound() pure returns (bool)"
];

const issuanceInterface = new Interface(ISSUANCE_ABI);

export const MINT_PUBLIC_DATA = issuanceInterface.encodeFunctionData("mintPublic", []);
export const CURRENT_PRICE_SELECTOR = issuanceInterface.getFunction("currentPrice").selector;

export function polygonProvider() {
  const url = process.env.Z1N_POLYGON_RPC || DEFAULT_POLYGON_RPC;
  return new JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true });
}

async function run(provider, fn) {
  if (provider) return fn(provider);
  const owned = polygonProvider();
  try {
    return await fn(owned);
  } finally {
    owned.destroy();
  }
}

export function assertAddress(address) {
  if (typeof address !== "string" || !isAddress(address)) {
    throw new Error("address must be a 0x-prefixed 20-byte hex string");
  }
  return getAddress(address);
}

// Decimal POL without trailing zeros. maxDecimals rounds half up; wei
// fields stay exact elsewhere, this is only the display form.
export function formatPol(wei, maxDecimals = 18) {
  if (typeof wei !== "bigint") wei = BigInt(wei);
  if (maxDecimals < 0 || maxDecimals > 18) throw new Error("maxDecimals must be 0-18");
  const negative = wei < 0n;
  const value = negative ? -wei : wei;
  const places = BigInt(maxDecimals);
  const unit = 10n ** (18n - places);
  const rounded = (value + unit / 2n) / unit;
  const base = 10n ** places;
  const whole = rounded / base;
  let frac = (rounded % base).toString().padStart(maxDecimals, "0").replace(/0+$/, "");
  if (maxDecimals === 0) frac = "";
  const body = frac ? whole.toString() + "." + frac : whole.toString();
  return negative ? "-" + body : body;
}

function displayPol(wei) {
  if (wei === 0n) return "0 POL";
  const shown = formatPol(wei, 6);
  if (shown === "0") return formatPol(wei) + " POL (" + wei.toString() + " wei)";
  return shown + " POL";
}

function count(value) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return value.toString();
  return Number(value);
}

function cleanRevert(error) {
  const raw = error?.shortMessage || error?.info?.error?.message || error?.message || String(error);
  const quoted = raw.match(/"([^"]+)"/);
  const text = (quoted?.[1] || raw).replace(/^execution reverted:?\s*/i, "");
  return text.slice(0, 180);
}

async function assertPolygon(provider) {
  const reported = BigInt(await provider.send("eth_chainId", []));
  if (reported !== BigInt(CHAIN_ID)) {
    throw new Error("RPC chain id is " + reported.toString() + ", expected " + CHAIN_ID);
  }
}

async function estimateMintGas(provider, from, value) {
  try {
    const gasLimit = await provider.estimateGas({
      to: CONTRACTS.issuance,
      data: MINT_PUBLIC_DATA,
      value,
      from
    });
    return { gasLimit, source: "eth_estimateGas", reason: null };
  } catch (error) {
    return { gasLimit: FALLBACK_MINT_GAS, source: "fallback", reason: cleanRevert(error) };
  }
}

async function priceStep(issuance, epoch, price) {
  try {
    const next = await issuance.calculatePrice(epoch + 1n);
    return next - price;
  } catch {
    return null;
  }
}

async function readQuote(provider, from) {
  await assertPolygon(provider);
  const issuance = new Contract(CONTRACTS.issuance, ISSUANCE_ABI, provider);
  const [price, status, paused, gasPrice] = await Promise.all([
    issuance.currentPrice(),
    issuance.mintStatus(),
    issuance.mintPaused(),
    provider.send("eth_gasPrice", []).then((hex) => BigInt(hex))
  ]);
  const epoch = status.epoch;
  const canMint = status.canMint;
  const step = await priceStep(issuance, epoch, price);
  const recommendedValueWei = price + SAFETY_MARGIN_WEI;

  let gas;
  if (paused) {
    gas = { gasLimit: FALLBACK_MINT_GAS, source: "fallback", reason: "Minting paused" };
  } else if (canMint === 0n) {
    gas = { gasLimit: FALLBACK_MINT_GAS, source: "fallback", reason: "Epoch mint cap reached" };
  } else {
    gas = await estimateMintGas(provider, from, recommendedValueWei);
  }

  return {
    price,
    epoch,
    canMint,
    paused,
    step,
    gasPrice,
    recommendedValueWei,
    gas,
    // mintStatus.price should match currentPrice(). A difference means the
    // epoch moved between the two calls.
    statusPrice: status.price
  };
}

function quoteFields(quote) {
  const gasEstimateWei = quote.gas.gasLimit * quote.gasPrice;
  const fields = {
    chainId: CHAIN_ID,
    contract: CONTRACTS.issuance,
    priceWei: quote.price.toString(),
    pricePol: formatPol(quote.price),
    epoch: count(quote.epoch),
    canMint: count(quote.canMint),
    mintPaused: quote.paused,
    gas: quote.gas.gasLimit.toString(),
    gasPriceWei: quote.gasPrice.toString(),
    gasEstimateWei: gasEstimateWei.toString(),
    gasEstimatePol: formatPol(gasEstimateWei),
    gasEstimateSource: quote.gas.source,
    safetyMarginWei: SAFETY_MARGIN_WEI.toString(),
    safetyMarginPol: formatPol(SAFETY_MARGIN_WEI),
    recommendedValueWei: quote.recommendedValueWei.toString(),
    recommendedValuePol: formatPol(quote.recommendedValueWei)
  };
  if (quote.step !== null) {
    fields.priceStepWei = quote.step.toString();
    fields.priceStepPol = formatPol(quote.step);
    fields.safetyMarginCoversNextEpoch = SAFETY_MARGIN_WEI >= quote.step;
  }
  if (quote.statusPrice !== quote.price) {
    fields.priceMovedDuringRead = true;
  }
  if (quote.gas.reason) fields.gasEstimateNote = quote.gas.reason;
  return fields;
}

function priceNote(quote) {
  const step = quote.step === null
    ? "The price can increase when the epoch changes."
    : "The on-chain step to the next epoch is " + formatPol(quote.step) + " POL.";
  const margin = "recommendedValue is currentPrice() plus " + formatPol(SAFETY_MARGIN_WEI)
    + " POL. The contract requires msg.value >= currentPrice() and refunds any excess.";
  const gas = "Gas is paid from the remaining balance, on top of value. The gas figure is gas limit times eth_gasPrice"
    + (quote.gas.source === "fallback" ? " (fallback limit, simulation did not run: " + quote.gas.reason + ")." : ".");
  const paused = quote.paused ? " Minting is paused." : "";
  const cap = !quote.paused && quote.canMint === 0n ? " This epoch's mint room is used up." : "";
  return step + " " + margin + " " + gas + paused + cap;
}

export async function getMintPrice(provider) {
  return run(provider, async (p) => {
    const quote = await readQuote(p, DUMMY_FROM);
    return {
      ...quoteFields(quote),
      function: "currentPrice()",
      priceCall: CURRENT_PRICE_SELECTOR,
      note: priceNote(quote)
    };
  });
}

async function tokenIdsOf(key, address, keyCount) {
  const ids = [];
  const limit = keyCount > BigInt(MAX_TOKEN_IDS) ? BigInt(MAX_TOKEN_IDS) : keyCount;
  for (let i = 0n; i < limit; i++) {
    try {
      ids.push(await key.tokenOfOwnerByIndex(address, i));
    } catch {
      break;
    }
  }
  return ids;
}

export function describeMintWallet(input) {
  const {
    address,
    balanceWei,
    priceWei,
    gasLimit,
    gasPriceWei,
    gasSource,
    gasReason,
    recommendedValueWei,
    keyCount,
    tokenIds,
    soulbound,
    maxPerAddress,
    mintedByAddress,
    remainingForAddress,
    epoch,
    canMint,
    mintPaused,
    priceStepWei
  } = input;

  const gasEstimateWei = gasLimit * gasPriceWei;
  const coversPriceAndGas = balanceWei >= priceWei + gasEstimateWei;
  const coversRecommendedValueAndGas = balanceWei >= recommendedValueWei + gasEstimateWei;
  const shortfallWei = coversPriceAndGas ? 0n : priceWei + gasEstimateWei - balanceWei;
  const marginShortfallWei = coversRecommendedValueAndGas
    ? 0n
    : recommendedValueWei + gasEstimateWei - balanceWei;
  const holdsKey = keyCount > 0n;
  const mintOpen = !mintPaused && canMint > 0n && remainingForAddress > 0n;

  const shown = tokenIds.slice(0, MAX_TOKEN_IDS);
  let idText = "";
  if (shown.length) {
    const listed = shown.map((id) => "#" + id.toString()).join(", ");
    const more = keyCount > BigInt(shown.length)
      ? ", and " + (keyCount - BigInt(shown.length)).toString() + " more"
      : "";
    idText = " (" + listed + more + ")";
  }

  const sentences = [];
  if (holdsKey) {
    const noun = keyCount === 1n ? "Key" : "Keys";
    const kind = soulbound ? "soulbound " : "";
    sentences.push("This wallet already holds " + keyCount.toString() + " " + kind + noun + idText + ".");
    if (soulbound) sentences.push("A Key stays on the address that holds it.");
  } else {
    sentences.push("This wallet holds no Z1N Key yet.");
  }

  if (mintPaused) {
    sentences.push("Minting is paused, so mintPublic() would revert.");
  } else if (canMint === 0n) {
    sentences.push("This epoch's mint room is used up, so mintPublic() would revert until the next epoch.");
  } else if (remainingForAddress === 0n) {
    sentences.push("This address is at the cap of " + maxPerAddress.toString() + " Keys.");
  }

  if (!coversPriceAndGas) {
    sentences.push(
      "Missing " + displayPol(shortfallWei) + " to cover the mint price plus gas. Balance is "
      + displayPol(balanceWei) + ". Price is " + displayPol(priceWei) + " and gas is about "
      + displayPol(gasEstimateWei) + "."
    );
  } else if (!coversRecommendedValueAndGas) {
    sentences.push(
      "The balance covers the current price plus gas. It is " + displayPol(marginShortfallWei)
      + " short of the recommended value, which adds " + formatPol(SAFETY_MARGIN_WEI)
      + " POL because the price can rise at an epoch boundary. Any payment above the price is refunded."
    );
  } else {
    sentences.push(
      "The balance of " + displayPol(balanceWei) + " covers the price (" + displayPol(priceWei)
      + "), the " + formatPol(SAFETY_MARGIN_WEI) + " POL safety margin, and about "
      + displayPol(gasEstimateWei) + " of gas."
    );
  }

  if (!holdsKey && mintOpen && coversRecommendedValueAndGas) {
    sentences.push("Nothing else is missing. Sign the unsigned mint transaction from this wallet.");
  } else if (holdsKey && mintOpen) {
    sentences.push(
      "Nothing is missing for an identity on this wallet. The contract allows up to "
      + maxPerAddress.toString() + " Keys on one address."
    );
  }

  if (gasSource === "fallback" && gasReason && !mintPaused && canMint !== 0n) {
    sentences.push("Gas is a fallback figure because the simulation reverted: " + gasReason + ".");
  }

  const body = {
    address,
    chainId: CHAIN_ID,
    balanceWei: balanceWei.toString(),
    balancePol: formatPol(balanceWei),
    holdsKey,
    keyCount: count(keyCount),
    tokenIds: shown.map((id) => id.toString()),
    soulbound: Boolean(soulbound),
    maxPerAddress: count(maxPerAddress),
    mintedByAddress: count(mintedByAddress),
    remainingForAddress: count(remainingForAddress),
    priceWei: priceWei.toString(),
    pricePol: formatPol(priceWei),
    epoch: count(epoch),
    canMint: count(canMint),
    mintPaused,
    mintOpen,
    gas: gasLimit.toString(),
    gasEstimateWei: gasEstimateWei.toString(),
    gasEstimatePol: formatPol(gasEstimateWei),
    gasEstimateSource: gasSource,
    safetyMarginWei: SAFETY_MARGIN_WEI.toString(),
    safetyMarginPol: formatPol(SAFETY_MARGIN_WEI),
    recommendedValueWei: recommendedValueWei.toString(),
    recommendedValuePol: formatPol(recommendedValueWei),
    coversPriceAndGas,
    coversRecommendedValueAndGas,
    shortfallWei: shortfallWei.toString(),
    shortfallPol: formatPol(shortfallWei),
    marginShortfallWei: marginShortfallWei.toString(),
    marginShortfallPol: formatPol(marginShortfallWei),
    explanation: sentences.join(" ")
  };
  if (priceStepWei !== null && priceStepWei !== undefined) {
    body.priceStepWei = priceStepWei.toString();
    body.priceStepPol = formatPol(priceStepWei);
  }
  if (keyCount > BigInt(shown.length)) body.tokenIdsTruncated = true;
  return body;
}

export async function checkMintWallet(provider, address) {
  const checksum = assertAddress(address);
  return run(provider, async (p) => {
    await assertPolygon(p);
    const issuance = new Contract(CONTRACTS.issuance, ISSUANCE_ABI, p);
    const key = new Contract(CONTRACTS.key, KEY_ABI, p);
    const [price, status, paused, balanceWei, keyCount, mintedByAddress, remainingForAddress, maxPerAddress, soulbound, gasPrice] = await Promise.all([
      issuance.currentPrice(),
      issuance.mintStatus(),
      issuance.mintPaused(),
      p.getBalance(checksum),
      key.balanceOf(checksum),
      issuance.mintedByAddress(checksum),
      issuance.remainingForAddress(checksum),
      issuance.MAX_PER_ADDRESS(),
      key.isSoulbound(),
      p.send("eth_gasPrice", []).then((hex) => BigInt(hex))
    ]);

    const epoch = status.epoch;
    const canMint = status.canMint;
    const step = await priceStep(issuance, epoch, price);
    const recommendedValueWei = price + SAFETY_MARGIN_WEI;
    let gas;
    if (paused) {
      gas = { gasLimit: FALLBACK_MINT_GAS, source: "fallback", reason: "Minting paused" };
    } else if (canMint === 0n) {
      gas = { gasLimit: FALLBACK_MINT_GAS, source: "fallback", reason: "Epoch mint cap reached" };
    } else if (remainingForAddress === 0n) {
      gas = { gasLimit: FALLBACK_MINT_GAS, source: "fallback", reason: "Max per address reached" };
    } else {
      gas = await estimateMintGas(p, checksum, recommendedValueWei);
    }

    const tokenIds = keyCount > 0n ? await tokenIdsOf(key, checksum, keyCount) : [];
    return describeMintWallet({
      address: checksum,
      balanceWei,
      priceWei: price,
      gasLimit: gas.gasLimit,
      gasPriceWei: gasPrice,
      gasSource: gas.source,
      gasReason: gas.reason,
      recommendedValueWei,
      keyCount,
      tokenIds,
      soulbound,
      maxPerAddress,
      mintedByAddress,
      remainingForAddress,
      epoch,
      canMint,
      mintPaused: paused,
      priceStepWei: step
    });
  });
}

export async function buildMintTx(provider) {
  return run(provider, async (p) => {
    const quote = await readQuote(p, DUMMY_FROM);
    const fields = quoteFields(quote);
    return {
      chainId: CHAIN_ID,
      to: CONTRACTS.issuance,
      data: MINT_PUBLIC_DATA,
      value: quote.recommendedValueWei.toString(),
      valueHex: "0x" + quote.recommendedValueWei.toString(16),
      gas: quote.gas.gasLimit.toString(),
      gasPriceWei: quote.gasPrice.toString(),
      gasEstimateWei: fields.gasEstimateWei,
      gasEstimatePol: fields.gasEstimatePol,
      gasEstimateSource: quote.gas.source,
      priceWei: quote.price.toString(),
      pricePol: formatPol(quote.price),
      safetyMarginWei: SAFETY_MARGIN_WEI.toString(),
      safetyMarginPol: formatPol(SAFETY_MARGIN_WEI),
      recommendedValueWei: quote.recommendedValueWei.toString(),
      recommendedValuePol: formatPol(quote.recommendedValueWei),
      unsigned: true,
      action: "mintPublic",
      contract: "Z1NIssuanceController",
      mintsTo: "msg.sender",
      warnings: [
        "Unsigned. This server does not take a private key, sign, or broadcast.",
        "Sign with the wallet that should hold the Key. mintPublic() mints to msg.sender.",
        "value is currentPrice() plus 0.05 POL. The contract refunds any excess over the price.",
        "The price can increase at an epoch boundary. Gas is paid on top of value.",
        quote.paused ? "Minting is paused. Sending this now would revert." : "Verify to, data, and value before signing."
      ]
    };
  });
}
