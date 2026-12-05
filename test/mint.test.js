import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Contract, Interface, JsonRpcProvider, getAddress, hexlify, randomBytes } from "ethers";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CONTRACTS } from "../encode.js";
import {
  CURRENT_PRICE_SELECTOR,
  FALLBACK_MINT_GAS,
  MINT_PUBLIC_DATA,
  SAFETY_MARGIN_WEI,
  buildMintTx,
  checkMintWallet,
  describeMintWallet,
  formatPol,
  getMintPrice
} from "../mint.js";
import { registerMintTools, registerReadTools } from "../tools.js";

const ISSUANCE = CONTRACTS.issuance.toLowerCase();
const KEY = CONTRACTS.key.toLowerCase();

const issuance = new Interface([
  "function currentPrice() view returns (uint256)",
  "function calculatePrice(uint256 epoch) pure returns (uint256)",
  "function mintStatus() view returns (uint256 canMint, uint256 price, uint256 epoch)",
  "function mintPaused() view returns (bool)",
  "function mintedByAddress(address) view returns (uint256)",
  "function remainingForAddress(address) view returns (uint256)",
  "function MAX_PER_ADDRESS() view returns (uint256)"
]);

const key = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function isSoulbound() pure returns (bool)"
]);

const PRICE = 27_363_000_000_000_000_000n;
const STEP = 21_000_000_000_000_000n;
const GAS_PRICE = 272_801_814_104n;
const GAS_LIMIT = 902_048n;
const GAS_COST = GAS_LIMIT * GAS_PRICE;

const RICH = "0x00000000000000000000000000000000000000a1";
const POOR = "0x00000000000000000000000000000000000000b2";
const HOLDER = "0x00000000000000000000000000000000000000c3";
const MARGIN = "0x00000000000000000000000000000000000000d4";
const CAPPED = "0x00000000000000000000000000000000000000e5";

function baseState(extra = {}) {
  return {
    chainId: "0x89",
    price: PRICE,
    statusPrice: null,
    epoch: 303n,
    canMint: 5031n,
    paused: false,
    step: STEP,
    maxPerAddress: 210n,
    gasPrice: GAS_PRICE,
    gasLimit: GAS_LIMIT,
    soulbound: true,
    forceEstimateRevert: false,
    calls: [],
    estimatedValues: [],
    accounts: {
      [RICH]: { balance: PRICE + SAFETY_MARGIN_WEI + GAS_COST + 10n ** 18n, tokenIds: [], minted: 0n },
      [POOR]: { balance: 10n ** 18n, tokenIds: [], minted: 0n },
      [HOLDER]: { balance: 100n * 10n ** 18n, tokenIds: [11n], minted: 1n },
      [MARGIN]: { balance: PRICE + GAS_COST, tokenIds: [], minted: 0n },
      [CAPPED]: { balance: 100n * 10n ** 18n, tokenIds: [1n], minted: 210n }
    },
    ...extra
  };
}

function accountOf(state, address) {
  return state.accounts[address.toLowerCase()] || { balance: 0n, tokenIds: [], minted: 0n };
}

function hexQuantity(value) {
  return "0x" + value.toString(16);
}

function encodeCall(state, to, data) {
  const addr = to.toLowerCase();
  if (addr === ISSUANCE) {
    const parsed = issuance.parseTransaction({ data });
    if (parsed.name === "currentPrice") {
      return issuance.encodeFunctionResult("currentPrice", [state.price]);
    }
    if (parsed.name === "calculatePrice") {
      const epoch = parsed.args[0];
      const value = state.price + (epoch - state.epoch) * state.step;
      return issuance.encodeFunctionResult("calculatePrice", [value]);
    }
    if (parsed.name === "mintStatus") {
      const price = state.statusPrice ?? state.price;
      return issuance.encodeFunctionResult("mintStatus", [state.canMint, price, state.epoch]);
    }
    if (parsed.name === "mintPaused") {
      return issuance.encodeFunctionResult("mintPaused", [state.paused]);
    }
    if (parsed.name === "MAX_PER_ADDRESS") {
      return issuance.encodeFunctionResult("MAX_PER_ADDRESS", [state.maxPerAddress]);
    }
    if (parsed.name === "mintedByAddress") {
      return issuance.encodeFunctionResult("mintedByAddress", [accountOf(state, parsed.args[0]).minted]);
    }
    if (parsed.name === "remainingForAddress") {
      const minted = accountOf(state, parsed.args[0]).minted;
      const left = minted >= state.maxPerAddress ? 0n : state.maxPerAddress - minted;
      return issuance.encodeFunctionResult("remainingForAddress", [left]);
    }
  }
  if (addr === KEY) {
    const parsed = key.parseTransaction({ data });
    if (parsed.name === "balanceOf") {
      const count = BigInt(accountOf(state, parsed.args[0]).tokenIds.length);
      return key.encodeFunctionResult("balanceOf", [count]);
    }
    if (parsed.name === "tokenOfOwnerByIndex") {
      const owned = accountOf(state, parsed.args[0]).tokenIds;
      const index = Number(parsed.args[1]);
      if (index >= owned.length) throw rpcError("execution reverted: owner index out of bounds");
      return key.encodeFunctionResult("tokenOfOwnerByIndex", [owned[index]]);
    }
    if (parsed.name === "isSoulbound") {
      return key.encodeFunctionResult("isSoulbound", [state.soulbound]);
    }
  }
  throw rpcError("unknown eth_call " + to + " " + data.slice(0, 10));
}

function rpcError(message) {
  const error = new Error(message);
  error.rpc = true;
  return error;
}

function dispatch(state, method, params) {
  state.calls.push(method);
  if (method === "eth_chainId") return state.chainId;
  if (method === "eth_gasPrice") return hexQuantity(state.gasPrice);
  if (method === "eth_getBalance") return hexQuantity(accountOf(state, params[0]).balance);
  if (method === "eth_call") return encodeCall(state, params[0].to, params[0].data);
  if (method === "eth_estimateGas") {
    const tx = params[0];
    state.estimatedValues.push(BigInt(tx.value));
    if (tx.data.toLowerCase() !== MINT_PUBLIC_DATA) {
      throw rpcError("estimateGas saw unexpected data " + tx.data);
    }
    if (state.forceEstimateRevert || state.paused) {
      throw rpcError("execution reverted: Minting paused");
    }
    const from = tx.from || "0x0000000000000000000000000000000000000000";
    const minted = accountOf(state, from).minted;
    if (minted >= state.maxPerAddress) throw rpcError("execution reverted: Max per address reached");
    return hexQuantity(state.gasLimit);
  }
  if (method === "eth_sendTransaction" || method === "eth_sendRawTransaction") {
    throw rpcError("refusing to broadcast from the mint mock");
  }
  throw rpcError("unhandled rpc method " + method);
}

function startMock(state) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const batch = Array.isArray(body);
    const calls = batch ? body : [body];
    const replies = calls.map((call) => {
      try {
        return { jsonrpc: "2.0", id: call.id, result: dispatch(state, call.method, call.params) };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id: call.id,
          error: { code: -32000, message: error.message }
        };
      }
    });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(batch ? replies : replies[0]));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: "http://127.0.0.1:" + port,
        state,
        close() {
          server.closeAllConnections();
          return new Promise((done) => server.close(() => done()));
        }
      });
    });
  });
}

async function withRpc(state, fn) {
  const mock = await startMock(state);
  const provider = new JsonRpcProvider(mock.url, 137, { staticNetwork: true });
  try {
    return await fn(provider, mock);
  } finally {
    provider.destroy();
    await mock.close();
  }
}

const quoteInput = {
  address: getAddress(RICH),
  balanceWei: 100n * 10n ** 18n,
  priceWei: PRICE,
  gasLimit: GAS_LIMIT,
  gasPriceWei: GAS_PRICE,
  gasSource: "eth_estimateGas",
  gasReason: null,
  recommendedValueWei: PRICE + SAFETY_MARGIN_WEI,
  keyCount: 0n,
  tokenIds: [],
  soulbound: true,
  maxPerAddress: 210n,
  mintedByAddress: 0n,
  remainingForAddress: 210n,
  epoch: 303n,
  canMint: 5031n,
  mintPaused: false,
  priceStepWei: STEP
};

describe("format and selectors", () => {
  test("POL display trims zeros and keeps wei exact at full precision", () => {
    assert.equal(formatPol(0n), "0");
    assert.equal(formatPol(1n), "0.000000000000000001");
    assert.equal(formatPol(SAFETY_MARGIN_WEI), "0.05");
    assert.equal(formatPol(PRICE), "27.363");
    assert.equal(formatPol(STEP), "0.021");
    assert.equal(formatPol(GAS_COST, 6), "0.24608");
  });

  test("mint calldata is the deployed mintPublic and currentPrice selectors", () => {
    assert.equal(MINT_PUBLIC_DATA, "0x8c874ebd");
    assert.equal(CURRENT_PRICE_SELECTOR, "0x9d1b464a");
  });

  test("mint.js has no signing or broadcast path", () => {
    const src = readFileSync(new URL("../mint.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /\bWallet\b|\bsignTransaction\b|\bsendTransaction\b|eth_sendRawTransaction|eth_sendTransaction/);
  });
});

describe("describeMintWallet", () => {
  test("a funded empty wallet is ready to mint", () => {
    const report = describeMintWallet({
      ...quoteInput,
      balanceWei: PRICE + SAFETY_MARGIN_WEI + GAS_COST
    });
    assert.equal(report.holdsKey, false);
    assert.equal(report.coversPriceAndGas, true);
    assert.equal(report.coversRecommendedValueAndGas, true);
    assert.equal(report.shortfallWei, "0");
    assert.equal(report.mintOpen, true);
    assert.match(report.explanation, /holds no Z1N Key/);
    assert.match(report.explanation, /Nothing else is missing/);
  });

  test("price plus gas is covered and the safety margin is not", () => {
    const report = describeMintWallet({ ...quoteInput, balanceWei: PRICE + GAS_COST });
    assert.equal(report.coversPriceAndGas, true);
    assert.equal(report.coversRecommendedValueAndGas, false);
    assert.equal(report.marginShortfallWei, SAFETY_MARGIN_WEI.toString());
    assert.match(report.explanation, /0\.05 POL/);
    assert.match(report.explanation, /refunded/);
  });

  test("a short balance names the missing POL", () => {
    const balance = 10n * 10n ** 18n;
    const report = describeMintWallet({ ...quoteInput, balanceWei: balance });
    const short = PRICE + GAS_COST - balance;
    assert.equal(report.coversPriceAndGas, false);
    assert.equal(report.shortfallWei, short.toString());
    assert.equal(report.shortfallPol, formatPol(short));
    assert.match(report.explanation, /Missing /);
  });

  test("an existing Key is reported with its token id", () => {
    const report = describeMintWallet({
      ...quoteInput,
      keyCount: 1n,
      tokenIds: [11n],
      mintedByAddress: 1n,
      remainingForAddress: 209n
    });
    assert.equal(report.holdsKey, true);
    assert.equal(report.soulbound, true);
    assert.deepEqual(report.tokenIds, ["11"]);
    assert.match(report.explanation, /already holds 1 soulbound Key \(#11\)/);
    assert.match(report.explanation, /Nothing is missing for an identity/);
  });

  test("paused minting and the per-address cap are stated plainly", () => {
    const paused = describeMintWallet({ ...quoteInput, mintPaused: true, canMint: 0n });
    assert.equal(paused.mintOpen, false);
    assert.match(paused.explanation, /Minting is paused/);

    const capped = describeMintWallet({
      ...quoteInput,
      keyCount: 210n,
      tokenIds: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n],
      mintedByAddress: 210n,
      remainingForAddress: 0n
    });
    assert.equal(capped.mintOpen, false);
    assert.equal(capped.tokenIds.length, 8);
    assert.equal(capped.tokenIdsTruncated, true);
    assert.match(capped.explanation, /cap of 210 Keys/);
  });
});

describe("mocked Polygon RPC", () => {
  test("price tool reads currentPrice and recommends price plus 0.05 POL", async () => {
    const state = baseState();
    await withRpc(state, async (provider) => {
      const quote = await getMintPrice(provider);
      assert.equal(quote.chainId, 137);
      assert.equal(quote.contract, CONTRACTS.issuance);
      assert.equal(quote.priceCall, "0x9d1b464a");
      assert.equal(quote.priceWei, PRICE.toString());
      assert.equal(quote.pricePol, "27.363");
      assert.equal(quote.recommendedValueWei, (PRICE + SAFETY_MARGIN_WEI).toString());
      assert.equal(quote.recommendedValuePol, "27.413");
      assert.equal(quote.safetyMarginPol, "0.05");
      assert.equal(quote.gas, GAS_LIMIT.toString());
      assert.equal(quote.gasEstimateWei, GAS_COST.toString());
      assert.equal(quote.gasEstimateSource, "eth_estimateGas");
      assert.equal(quote.priceStepPol, "0.021");
      assert.equal(quote.safetyMarginCoversNextEpoch, true);
      assert.equal(quote.epoch, 303);
      assert.equal(quote.mintPaused, false);
      assert.match(quote.note, /refunds any excess/);
      assert.equal(state.estimatedValues.length, 1);
      assert.equal(state.estimatedValues[0], PRICE + SAFETY_MARGIN_WEI);
      assert.equal(state.calls.includes("eth_sendTransaction"), false);
      assert.equal(state.calls.includes("eth_sendRawTransaction"), false);
    });
  });

  test("a paused mint still returns the price and a fallback gas limit", async () => {
    const state = baseState({ paused: true });
    await withRpc(state, async (provider) => {
      const quote = await getMintPrice(provider);
      assert.equal(quote.priceWei, PRICE.toString());
      assert.equal(quote.mintPaused, true);
      assert.equal(quote.gas, FALLBACK_MINT_GAS.toString());
      assert.equal(quote.gasEstimateSource, "fallback");
      assert.match(quote.note, /Minting is paused/);
      assert.equal(state.calls.includes("eth_estimateGas"), false);
    });
  });

  test("a wrong chain id is rejected", async () => {
    const state = baseState({ chainId: "0x1" });
    await withRpc(state, async (provider) => {
      await assert.rejects(() => getMintPrice(provider), /expected 137/);
    });
  });

  test("wallet check covers balance, an existing Key, and a shortfall", async () => {
    const state = baseState();
    await withRpc(state, async (provider) => {
      const rich = await checkMintWallet(provider, RICH);
      assert.equal(rich.address, getAddress(RICH));
      assert.equal(rich.holdsKey, false);
      assert.equal(rich.keyCount, 0);
      assert.equal(rich.coversPriceAndGas, true);
      assert.equal(rich.coversRecommendedValueAndGas, true);
      assert.equal(rich.soulbound, true);
      assert.match(rich.explanation, /Nothing else is missing/);

      const poor = await checkMintWallet(provider, POOR.toLowerCase());
      assert.equal(poor.coversPriceAndGas, false);
      assert.match(poor.explanation, /Missing /);
      assert.equal(poor.shortfallWei, (PRICE + GAS_COST - 10n ** 18n).toString());

      const holder = await checkMintWallet(provider, HOLDER);
      assert.equal(holder.holdsKey, true);
      assert.deepEqual(holder.tokenIds, ["11"]);
      assert.equal(holder.mintedByAddress, 1);
      assert.equal(holder.remainingForAddress, 209);
      assert.match(holder.explanation, /already holds 1 soulbound Key \(#11\)/);

      const margin = await checkMintWallet(provider, MARGIN);
      assert.equal(margin.coversPriceAndGas, true);
      assert.equal(margin.coversRecommendedValueAndGas, false);
      assert.equal(margin.marginShortfallWei, SAFETY_MARGIN_WEI.toString());

      const capped = await checkMintWallet(provider, CAPPED);
      assert.equal(capped.holdsKey, true);
      assert.equal(capped.mintOpen, false);
      assert.equal(capped.gasEstimateSource, "fallback");
      assert.match(capped.explanation, /cap of 210/);

      assert.equal(state.calls.includes("eth_sendRawTransaction"), false);
    });
  });

  test("a bad address is rejected before any RPC call", async () => {
    let called = false;
    const provider = { async send() { called = true; } };
    const secret = "0x" + "ab".repeat(32);
    await assert.rejects(() => checkMintWallet(provider, secret), (error) => {
      assert.match(error.message, /20-byte/);
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes("ab"), false);
      return true;
    });
    assert.equal(called, false);
  });

  test("build-mint-tx is unsigned and uses the recommended value", async () => {
    const state = baseState();
    await withRpc(state, async (provider) => {
      const tx = await buildMintTx(provider);
      assert.equal(tx.chainId, 137);
      assert.equal(tx.to, CONTRACTS.issuance);
      assert.equal(tx.data, "0x8c874ebd");
      assert.equal(tx.value, (PRICE + SAFETY_MARGIN_WEI).toString());
      assert.equal(tx.valueHex, "0x" + (PRICE + SAFETY_MARGIN_WEI).toString(16));
      assert.equal(tx.gas, GAS_LIMIT.toString());
      assert.equal(tx.unsigned, true);
      assert.equal(tx.action, "mintPublic");
      assert.equal(tx.mintsTo, "msg.sender");
      assert.equal(tx.privateKey, undefined);
      assert.equal(tx.signature, undefined);
      assert.match(tx.warnings.join(" "), /does not take a private key/);
      assert.equal(state.calls.includes("eth_sendTransaction"), false);
      assert.equal(state.calls.includes("eth_sendRawTransaction"), false);
    });
  });

  test("simulation failure falls back without broadcasting", async () => {
    const state = baseState({ forceEstimateRevert: true });
    await withRpc(state, async (provider) => {
      const tx = await buildMintTx(provider);
      assert.equal(tx.gas, FALLBACK_MINT_GAS.toString());
      assert.equal(tx.gasEstimateSource, "fallback");
      assert.equal(tx.value, (PRICE + SAFETY_MARGIN_WEI).toString());
      assert.equal(state.calls.includes("eth_sendRawTransaction"), false);
    });
  });
});

describe("tool registration", () => {
  test("stdio registers the three mint tools and the hosted reads do not", () => {
    const local = new McpServer({ name: "z1n", version: "0.3.0" });
    registerReadTools(local);
    registerMintTools(local);
    for (const name of ["z1n_get_mint_price", "z1n_check_mint_wallet", "z1n_build_mint_tx"]) {
      assert.ok(local._registeredTools[name], name);
    }

    const hosted = new McpServer({ name: "z1n", version: "0.3.0" });
    registerReadTools(hosted);
    const names = Object.keys(hosted._registeredTools);
    assert.equal(names.some((name) => name.includes("mint")), false);

    const http = readFileSync(new URL("../http.js", import.meta.url), "utf8");
    const server = readFileSync(new URL("../server.js", import.meta.url), "utf8");
    assert.doesNotMatch(http, /registerMintTools\s*\(/);
    assert.doesNotMatch(http, /registerBuilderTools\s*\(/);
    assert.match(http, /registerReadTools\(server\)/);
    assert.match(server, /registerMintTools\(server\)/);
  });

  test("the MCP handlers return the same quote through the mock RPC", async () => {
    const state = baseState();
    const mock = await startMock(state);
    const previous = process.env.Z1N_POLYGON_RPC;
    process.env.Z1N_POLYGON_RPC = mock.url;
    try {
      const server = new McpServer({ name: "z1n", version: "0.3.0" });
      registerMintTools(server);
      const price = await server._registeredTools.z1n_get_mint_price.handler({});
      const body = JSON.parse(price.content[0].text);
      assert.equal(body.priceWei, PRICE.toString());
      assert.equal(body.recommendedValueWei, (PRICE + SAFETY_MARGIN_WEI).toString());

      const wallet = await server._registeredTools.z1n_check_mint_wallet.handler({ address: HOLDER });
      const checked = JSON.parse(wallet.content[0].text);
      assert.equal(checked.holdsKey, true);

      const built = await server._registeredTools.z1n_build_mint_tx.handler({});
      const tx = JSON.parse(built.content[0].text);
      assert.equal(tx.data, "0x8c874ebd");
      assert.equal(tx.unsigned, true);
      assert.equal(state.calls.includes("eth_sendRawTransaction"), false);
    } finally {
      if (previous === undefined) delete process.env.Z1N_POLYGON_RPC;
      else process.env.Z1N_POLYGON_RPC = previous;
      await mock.close();
    }
  });

  test("package version is 0.3.0 in the files the publish workflow checks", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const manifest = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
    assert.equal(pkg.version, "0.3.0");
    assert.equal(manifest.version, "0.3.0");
    assert.equal(manifest.packages[0].version, "0.3.0");
    assert.ok(pkg.files.includes("mint.js"));
    const server = readFileSync(new URL("../server.js", import.meta.url), "utf8");
    assert.match(server, /version: "0\.3\.0"/);
  });
});

test("live Polygon RPC", {
  skip: process.env.Z1N_LIVE_RPC ? false : "set Z1N_LIVE_RPC=1 to read Polygon",
  timeout: 60_000
}, async () => {
  delete process.env.Z1N_POLYGON_RPC;
  const quote = await getMintPrice();
  assert.equal(quote.chainId, 137);
  assert.equal(quote.priceCall, "0x9d1b464a");
  assert.equal(quote.contract, CONTRACTS.issuance);
  const price = BigInt(quote.priceWei);
  assert.ok(price > 21n * 10n ** 18n);
  assert.equal(quote.recommendedValueWei, (price + SAFETY_MARGIN_WEI).toString());
  assert.equal(quote.mintPaused, false);
  assert.ok(BigInt(quote.gas) > 100_000n);
  assert.ok(BigInt(quote.gasEstimateWei) > 0n);

  const tx = await buildMintTx();
  assert.equal(tx.to, CONTRACTS.issuance);
  assert.equal(tx.data, "0x8c874ebd");
  assert.equal(tx.chainId, 137);
  assert.equal(tx.unsigned, true);
  assert.equal(tx.value, (BigInt(tx.priceWei) + SAFETY_MARGIN_WEI).toString());
  assert.equal(tx.privateKey, undefined);

  // A fresh 20-byte address. 0x1 is a precompile and holds POL on Polygon.
  const fresh = getAddress(hexlify(randomBytes(20)));
  const empty = await checkMintWallet(undefined, fresh);
  assert.equal(empty.holdsKey, false);
  assert.equal(empty.soulbound, true);
  assert.equal(empty.balanceWei, "0");
  assert.equal(empty.coversPriceAndGas, false);
  assert.match(empty.explanation, /Missing /);

  const provider = new JsonRpcProvider("https://polygon-bor-rpc.publicnode.com", 137, { staticNetwork: true });
  try {
    const key = new Contract(CONTRACTS.key, ["function ownerOf(uint256) view returns (address)"], provider);
    const owner = await key.ownerOf(1);
    const holder = await checkMintWallet(undefined, owner);
    assert.equal(holder.holdsKey, true);
    assert.equal(holder.soulbound, true);
    assert.ok(BigInt(holder.balanceWei) >= 0n);
    assert.match(holder.explanation, /already holds/);
  } finally {
    provider.destroy();
  }
});
