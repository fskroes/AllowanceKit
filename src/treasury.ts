import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MockChain } from "./chain.ts";
import { ChannelStore } from "./channels.ts";
import { Ledger } from "./ledger.ts";
import { family, NETWORKS } from "./live.ts";
import { withLock } from "./lock.ts";
import {
  assertValidEnvName,
  readMode,
  resolveAgentKey,
  TREASURY_KEY_ENV,
  writeAgentMode,
  type ModeInfo,
} from "./mode.ts";
import { fmtUsd, usd } from "./money.ts";
import { PolicyStore } from "./policy.ts";
import { ReservationStore } from "./reservations.ts";
import {
  normalizeSolanaKey,
  solanaNetworkInfo,
  solanaSigner,
  solBalanceLamportsSolana,
  usdcBalanceMicroSolana,
} from "./solana.ts";
import { RPC_DEFAULTS, RpcError, usdcBalanceMicro } from "./usdc.ts";
import { allowanceRemaining, createAgent, DEFAULT_AGENT_NAME } from "./wallet.ts";

export type TreasuryErrorCode =
  | "missing_key"
  | "same_wallet"
  | "invalid_amount"
  | "insufficient_usdc"
  | "insufficient_gas"
  | "funds_encumbered"
  | "unsupported_network"
  | "transfer_failed";

export class TreasuryError extends Error {
  code: TreasuryErrorCode;

  constructor(code: TreasuryErrorCode, message: string) {
    super(message);
    this.name = "TreasuryError";
    this.code = code;
  }
}

export interface TreasuryTransferRequest {
  direction: "fund" | "sweep";
  network: string;
  rpcUrl: string;
  from: string;
  to: string;
  amountMicro: bigint;
  senderKey: string;
  relayKey?: string;
}

export interface TreasuryTransferResult {
  txHash: string;
  relayedByTreasury?: boolean;
}

export interface BalanceReadRequest {
  network: string;
  rpcUrl: string;
  address: string;
}

export interface FundOptions {
  stateDir: string;
  agentName?: string;
  amountUsd: number;
  treasuryPrivateKey?: string;
  treasuryKeyEnv?: string;
  rpcUrl?: string;
  env?: NodeJS.ProcessEnv;
  transfer?: (req: TreasuryTransferRequest) => Promise<TreasuryTransferResult>;
}

export interface FundResult {
  mode: "practice" | "live";
  agentName: string;
  from: string;
  to: string;
  amountMicro: bigint;
  txHash: string;
  remainingMicro: bigint;
  totalBudgetUsd: number;
  network?: string;
}

export interface SweepOptions {
  stateDir: string;
  agentName?: string;
  amountUsd?: number | "all";
  toAddress?: string;
  agentPrivateKey?: string;
  agentKeyEnv?: string;
  treasuryPrivateKey?: string;
  treasuryKeyEnv?: string;
  rpcUrl?: string;
  env?: NodeJS.ProcessEnv;
  transfer?: (req: TreasuryTransferRequest) => Promise<TreasuryTransferResult>;
  readBalance?: (req: BalanceReadRequest) => Promise<bigint>;
}

export interface SweepResult {
  mode: "practice" | "live";
  agentName: string;
  from: string;
  to: string;
  amountMicro: bigint;
  txHash: string;
  remainingMicro: bigint;
  totalBudgetUsd: number;
  relayedByTreasury: boolean;
  network?: string;
}

const ERC20_TRANSFER_SELECTOR = "0xa9059cbb";
const TRANSFER_WITH_AUTH_SELECTOR = "0xe3ee160e";
const DEFAULT_ERC20_GAS = 65_000n;
const DEFAULT_EIP3009_GAS = 95_000n;
const MIN_SOL_FEE_LAMPORTS = 5_000n;
const PRACTICE_TREASURY_SEED_USD = 1_000;

const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

interface EvmAccountLike {
  address: `0x${string}`;
  signTypedData(args: unknown): Promise<`0x${string}`>;
  signTransaction(tx: Record<string, unknown>): Promise<`0x${string}`>;
}

function normalizePk(pk: string): `0x${string}` {
  const trimmed = pk.trim();
  return (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as `0x${string}`;
}

async function evmAccountFromKey(privateKey: string): Promise<EvmAccountLike> {
  let privateKeyToAccount: (pk: string) => EvmAccountLike;
  try {
    const viemAccounts = "viem/accounts";
    ({ privateKeyToAccount } = await import(viemAccounts));
  } catch {
    throw new TreasuryError("unsupported_network", "EVM treasury transfers need viem: npm i viem");
  }
  return privateKeyToAccount(normalizePk(privateKey));
}

function pad32Hex(hexNoPrefix: string): string {
  return hexNoPrefix.toLowerCase().padStart(64, "0");
}

function padUint256(value: bigint): string {
  return pad32Hex(value.toString(16));
}

function padAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address))
    throw new TreasuryError("transfer_failed", `"${address}" is not an EVM address`);
  return pad32Hex(address.slice(2));
}

export function encodeErc20Transfer(to: string, amountMicro: bigint): `0x${string}` {
  return `${ERC20_TRANSFER_SELECTOR}${padAddress(to)}${padUint256(amountMicro)}` as `0x${string}`;
}

export function encodeTransferWithAuthorization(args: {
  from: string;
  to: string;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: `0x${string}`;
  signature: `0x${string}`;
}): `0x${string}` {
  const sig = args.signature.slice(2);
  if (sig.length !== 130)
    throw new TreasuryError("transfer_failed", `expected 65-byte EIP-3009 signature, got ${sig.length / 2} bytes`);
  const r = sig.slice(0, 64);
  const s = sig.slice(64, 128);
  let v = parseInt(sig.slice(128, 130), 16);
  if (v < 27) v += 27;
  const nonceHex = args.nonce.slice(2).padStart(64, "0");
  return (
    TRANSFER_WITH_AUTH_SELECTOR +
    padAddress(args.from) +
    padAddress(args.to) +
    padUint256(args.value) +
    padUint256(args.validAfter) +
    padUint256(args.validBefore) +
    nonceHex +
    padUint256(BigInt(v)) +
    r +
    s
  ) as `0x${string}`;
}

async function evmRpc<T = string>(rpcUrl: string, method: string, params: unknown[], timeoutMs = 10_000): Promise<T> {
  let res: Response;
  try {
    res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new RpcError(`RPC request ${method} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new RpcError(`HTTP ${res.status} on ${method}`);
  const body = (await res.json().catch(() => null)) as { result?: T; error?: { message?: string } } | null;
  if (!body) throw new RpcError(`invalid JSON response for ${method}`);
  if (body.error) throw new RpcError(body.error.message ?? `RPC error on ${method}`);
  if (body.result === undefined) throw new RpcError(`missing result on ${method}`);
  return body.result;
}

function parseHexBigInt(hex: string): bigint {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex))
    throw new RpcError(`unexpected hex quantity: ${String(hex)}`);
  return hex === "0x" ? 0n : BigInt(hex);
}

async function checkEvmGas(
  rpcUrl: string,
  payerAddress: string,
  to: string,
  data: `0x${string}`,
  fallbackGas: bigint,
): Promise<{ gasLimit: bigint; gasPrice: bigint; ethBalance: bigint; requiredWei: bigint }> {
  const [balHex, priceHex] = await Promise.all([
    evmRpc<string>(rpcUrl, "eth_getBalance", [payerAddress, "latest"]),
    evmRpc<string>(rpcUrl, "eth_gasPrice", []),
  ]);
  const ethBalance = parseHexBigInt(balHex);
  const gasPrice = parseHexBigInt(priceHex);
  let gasLimit = fallbackGas;
  try {
    const estHex = await evmRpc<string>(rpcUrl, "eth_estimateGas", [{ from: payerAddress, to, data }]);
    const est = parseHexBigInt(estHex);
    if (est > 0n) gasLimit = (est * 12n) / 10n;
  } catch {
    gasLimit = fallbackGas;
  }
  const requiredWei = gasLimit * gasPrice;
  return { gasLimit, gasPrice, ethBalance, requiredWei };
}

async function broadcastEvmTx(
  rpcUrl: string,
  chainId: number,
  signer: EvmAccountLike,
  to: `0x${string}`,
  data: `0x${string}`,
  gas: bigint,
  gasPrice: bigint,
): Promise<string> {
  const nonceHex = await evmRpc<string>(rpcUrl, "eth_getTransactionCount", [signer.address, "pending"]);
  const nonce = Number(parseHexBigInt(nonceHex));
  const raw = await signer.signTransaction({
    chainId,
    to,
    data,
    gas,
    gasPrice,
    nonce,
    value: 0n,
    type: "legacy",
  });
  return evmRpc<string>(rpcUrl, "eth_sendRawTransaction", [raw]);
}

function fmtEthWei(wei: bigint): string {
  const whole = wei / 1_000_000_000_000_000_000n;
  const frac = (wei % 1_000_000_000_000_000_000n).toString().padStart(18, "0").slice(0, 6);
  return `${whole}.${frac} ETH`;
}

async function executeEvmTransfer(req: TreasuryTransferRequest): Promise<TreasuryTransferResult> {
  const info = NETWORKS[req.network];
  if (!info) throw new TreasuryError("unsupported_network", `unsupported EVM network "${req.network}"`);

  const balance = await usdcBalanceMicro(req.rpcUrl, info.usdc, req.from);
  if (balance < req.amountMicro)
    throw new TreasuryError(
      "insufficient_usdc",
      `${req.direction === "fund" ? "treasury" : "agent sub-wallet"} holds ${fmtUsd(balance)} USDC on ${req.network}, below ${fmtUsd(req.amountMicro)}`,
    );

  const sender = await evmAccountFromKey(req.senderKey);
  const directData = encodeErc20Transfer(req.to, req.amountMicro);
  const senderGas = await checkEvmGas(req.rpcUrl, sender.address, info.usdc, directData, DEFAULT_ERC20_GAS);

  if (senderGas.ethBalance >= senderGas.requiredWei && senderGas.ethBalance > 0n) {
    const txHash = await broadcastEvmTx(
      req.rpcUrl,
      info.chainId,
      sender,
      info.usdc as `0x${string}`,
      directData,
      senderGas.gasLimit,
      senderGas.gasPrice,
    );
    return { txHash, relayedByTreasury: false };
  }

  if (req.direction === "sweep" && req.relayKey) {
    const relayer = await evmAccountFromKey(req.relayKey);
    const now = Math.floor(Date.now() / 1000);
    const validAfter = BigInt(now - 60);
    const validBefore = BigInt(now + 300);
    const nonce = `0x${crypto.randomBytes(32).toString("hex")}` as `0x${string}`;
    const signature = await sender.signTypedData({
      domain: {
        name: info.domainName,
        version: info.domainVersion,
        chainId: info.chainId,
        verifyingContract: info.usdc as `0x${string}`,
      },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: sender.address,
        to: req.to as `0x${string}`,
        value: req.amountMicro,
        validAfter,
        validBefore,
        nonce,
      },
    });
    const authData = encodeTransferWithAuthorization({
      from: sender.address,
      to: req.to,
      value: req.amountMicro,
      validAfter,
      validBefore,
      nonce,
      signature,
    });
    const relayGas = await checkEvmGas(req.rpcUrl, relayer.address, info.usdc, authData, DEFAULT_EIP3009_GAS);
    if (relayGas.ethBalance < relayGas.requiredWei || relayGas.ethBalance === 0n)
      throw new TreasuryError(
        "insufficient_gas",
        `treasury wallet ${relayer.address} has ${fmtEthWei(relayGas.ethBalance)} on ${req.network}, needs ~${fmtEthWei(relayGas.requiredWei)} for gas to relay EIP-3009 sweep`,
      );
    const txHash = await broadcastEvmTx(
      req.rpcUrl,
      info.chainId,
      relayer,
      info.usdc as `0x${string}`,
      authData,
      relayGas.gasLimit,
      relayGas.gasPrice,
    );
    return { txHash, relayedByTreasury: true };
  }

  const hint =
    req.direction === "sweep"
      ? ` Fund gas ETH on ${sender.address} or set ${TREASURY_KEY_ENV} to relay a gasless EIP-3009 sweep.`
      : ` Send native ETH to treasury ${sender.address} on ${req.network} before funding sub-wallets.`;
  throw new TreasuryError(
    "insufficient_gas",
    `${req.direction === "fund" ? "treasury" : "agent sub-wallet"} ${sender.address} has ${fmtEthWei(senderGas.ethBalance)} on ${req.network}, needs ~${fmtEthWei(senderGas.requiredWei)} for gas.${hint}`,
  );
}

async function executeSolanaTransfer(req: TreasuryTransferRequest): Promise<TreasuryTransferResult> {
  const sinfo = solanaNetworkInfo(req.network);
  if (!sinfo) throw new TreasuryError("unsupported_network", `unsupported Solana network "${req.network}"`);

  const balance = await usdcBalanceMicroSolana(req.rpcUrl, sinfo.mint, req.from);
  if (balance < req.amountMicro)
    throw new TreasuryError(
      "insufficient_usdc",
      `${req.direction === "fund" ? "treasury" : "agent sub-wallet"} holds ${fmtUsd(balance)} USDC on ${req.network}, below ${fmtUsd(req.amountMicro)}`,
    );

  const sender = solanaSigner(normalizeSolanaKey(req.senderKey));
  const relayer = req.direction === "sweep" && req.relayKey ? solanaSigner(normalizeSolanaKey(req.relayKey)) : undefined;
  const feePayerAddr = relayer ? relayer.address : sender.address;
  const lamports = await solBalanceLamportsSolana(req.rpcUrl, feePayerAddr);
  if (lamports < MIN_SOL_FEE_LAMPORTS) {
    const role = relayer ? "treasury fee payer" : req.direction === "fund" ? "treasury" : "agent sub-wallet";
    const hint =
      req.direction === "sweep" && !relayer
        ? ` Add SOL for fees or set ${TREASURY_KEY_ENV} so the treasury pays transaction fees.`
        : ` Add SOL to ${feePayerAddr} on ${req.network}.`;
    throw new TreasuryError(
      "insufficient_gas",
      `${role} ${feePayerAddr} holds ${(Number(lamports) / 1e9).toFixed(6)} SOL, below the minimum fee.${hint}`,
    );
  }

  let kit: Record<string, any>;
  let tokenProg: Record<string, any>;
  try {
    kit = await import("@solana/kit");
    tokenProg = await import("@solana-program/token");
  } catch {
    throw new TreasuryError("unsupported_network", "Solana treasury transfers need @solana/kit and @solana-program/token");
  }

  const rpc = kit.createSolanaRpc(req.rpcUrl);
  const mintAddr = kit.address(sinfo.mint);
  const fromOwner = kit.address(req.from);
  const toOwner = kit.address(req.to);
  const tokenProgramAddr = kit.address(sinfo.tokenProgram);
  const [fromAta] = await tokenProg.findAssociatedTokenPda({ owner: fromOwner, mint: mintAddr, tokenProgram: tokenProgramAddr });
  const [toAta] = await tokenProg.findAssociatedTokenPda({ owner: toOwner, mint: mintAddr, tokenProgram: tokenProgramAddr });

  const toInfo = await rpc.getAccountInfo(toAta, { encoding: "base64" }).send();
  const instructions: unknown[] = [];
  if (!toInfo?.value) {
    const ataRent = 2_050_000n;
    if (lamports < ataRent)
      throw new TreasuryError(
        "insufficient_gas",
        `${feePayerAddr} holds ${(Number(lamports) / 1e9).toFixed(6)} SOL; creating destination USDC token account needs ~0.00205 SOL`,
      );
    instructions.push(
      tokenProg.getCreateAssociatedTokenInstruction({
        payer: { address: kit.address(feePayerAddr), signTransactions: (relayer ?? sender).signTransactions },
        ata: toAta,
        owner: toOwner,
        mint: mintAddr,
        tokenProgram: tokenProgramAddr,
      }),
    );
  }

  instructions.push(
    tokenProg.getTransferCheckedInstruction({
      source: fromAta,
      mint: mintAddr,
      destination: toAta,
      authority: { address: fromOwner, signTransactions: sender.signTransactions },
      amount: req.amountMicro,
      decimals: 6,
    }),
  );

  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
  let msg = kit.createTransactionMessage({ version: 0 });
  msg = kit.setTransactionMessageFeePayer(kit.address(feePayerAddr), msg);
  msg = kit.setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, msg);
  msg = kit.appendTransactionMessageInstructions(instructions, msg);
  const compiled = kit.compileTransaction(msg);
  const [senderSig] = await sender.signTransactions([compiled]);
  let signatures = { ...compiled.signatures, ...senderSig };
  if (relayer) {
    const [relaySig] = await relayer.signTransactions([compiled]);
    signatures = { ...signatures, ...relaySig };
  }
  const signed = { ...compiled, signatures };
  const wire = kit.getBase64EncodedWireTransaction(signed);
  const sig = await rpc.sendTransaction(wire, { encoding: "base64" }).send();
  return { txHash: String(sig), relayedByTreasury: Boolean(relayer) };
}

async function executeLiveTransfer(req: TreasuryTransferRequest): Promise<TreasuryTransferResult> {
  const fam = family(req.network);
  if (fam === "evm") return executeEvmTransfer(req);
  if (fam === "solana") return executeSolanaTransfer(req);
  throw new TreasuryError("unsupported_network", `unsupported network "${req.network}"`);
}

async function addressFromKey(network: string, privateKey: string): Promise<string> {
  const fam = family(network);
  if (fam === "evm") return (await evmAccountFromKey(privateKey)).address;
  if (fam === "solana") return solanaSigner(normalizeSolanaKey(privateKey)).address;
  throw new TreasuryError("unsupported_network", `unsupported network "${network}"`);
}

function sameAddress(a: string, b: string, fam: "evm" | "solana" | undefined): boolean {
  return fam === "evm" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveRpc(mode: ModeInfo, override?: string): string {
  if (override) return override;
  if (mode.rpcUrl) return mode.rpcUrl;
  const net = mode.network ?? "";
  if (RPC_DEFAULTS[net]) return RPC_DEFAULTS[net];
  const sol = solanaNetworkInfo(net);
  if (sol) return sol.defaultRpc;
  throw new TreasuryError("unsupported_network", `no RPC URL configured for "${net}"`);
}

async function readLiveUsdcBalance(req: BalanceReadRequest): Promise<bigint> {
  const fam = family(req.network);
  if (fam === "evm") {
    const info = NETWORKS[req.network];
    if (!info) throw new TreasuryError("unsupported_network", `unsupported network "${req.network}"`);
    return usdcBalanceMicro(req.rpcUrl, info.usdc, req.address);
  }
  if (fam === "solana") {
    const info = solanaNetworkInfo(req.network);
    if (!info) throw new TreasuryError("unsupported_network", `unsupported network "${req.network}"`);
    return usdcBalanceMicroSolana(req.rpcUrl, info.mint, req.address);
  }
  throw new TreasuryError("unsupported_network", `unsupported network "${req.network}"`);
}

function loadOrCreatePracticeTreasury(chain: MockChain, stateDir: string): string {
  const file = path.join(stateDir, "treasury.json");
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { address?: string };
    if (parsed.address && chain.hasAccount(parsed.address)) return parsed.address;
  }
  const { address } = chain.createAccount();
  chain.faucet(address, usd(PRACTICE_TREASURY_SEED_USD));
  fs.writeFileSync(file, JSON.stringify({ address }, null, 2));
  return address;
}

function microToUsdNumber(micro: bigint): number {
  return Number(micro) / 1_000_000;
}

export async function fundAgent(opts: FundOptions): Promise<FundResult> {
  if (!Number.isFinite(opts.amountUsd) || opts.amountUsd <= 0)
    throw new TreasuryError("invalid_amount", `fund amount must be a positive dollar amount, got ${opts.amountUsd}`);
  if (opts.amountUsd > 1_000_000)
    throw new TreasuryError("invalid_amount", `fund amount of $${opts.amountUsd} exceeds the $1,000,000 safety limit`);

  const stateDir = path.resolve(opts.stateDir);
  const agentName = opts.agentName ?? DEFAULT_AGENT_NAME;
  const amountMicro = usd(opts.amountUsd);
  const env = opts.env ?? process.env;
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "allowance.lock");

  return withLock(lockPath, async () => {
    const mode = readMode(stateDir, agentName);
    const ledger = new Ledger(stateDir);
    const policyStore = new PolicyStore(stateDir, agentName);

    if (mode.mode === "live") {
      if (!mode.address || !mode.network)
        throw new TreasuryError("unsupported_network", `live agent "${agentName}" is missing a wallet address or network`);
      const fam = family(mode.network);
      if (!fam) throw new TreasuryError("unsupported_network", `unsupported network "${mode.network}"`);
      const treasuryKeyEnv = assertValidEnvName(opts.treasuryKeyEnv ?? mode.treasuryKeyEnv ?? TREASURY_KEY_ENV);
      const treasuryKey = opts.treasuryPrivateKey?.trim() || env[treasuryKeyEnv]?.trim();
      if (!treasuryKey)
        throw new TreasuryError(
          "missing_key",
          `fund needs the Treasury private key in ${treasuryKeyEnv} (read from env only, never written to disk)`,
        );
      const treasuryAddress = await addressFromKey(mode.network, treasuryKey);
      if (sameAddress(treasuryAddress, mode.address, fam))
        throw new TreasuryError(
          "same_wallet",
          `treasury (${treasuryAddress}) and agent "${agentName}" share the same address; use separate keys for sub-wallet isolation`,
        );
      const rpcUrl = resolveRpc(mode, opts.rpcUrl);
      const runTransfer = opts.transfer ?? executeLiveTransfer;
      const { txHash } = await runTransfer({
        direction: "fund",
        network: mode.network,
        rpcUrl,
        from: treasuryAddress,
        to: mode.address,
        amountMicro,
        senderKey: treasuryKey,
      });

      writeAgentMode(
        stateDir,
        agentName,
        { network: mode.network, address: mode.address, rpcUrl, keyEnv: mode.keyEnv },
        { treasuryAddress, treasuryKeyEnv },
      );

      const totals = ledger.totals(agentName, 0);
      const nextNetFunded = totals.topupsMicro + amountMicro;
      const balanceAfter = nextNetFunded > totals.spendTotalMicro ? nextNetFunded - totals.spendTotalMicro : 0n;
      const now = new Date().toISOString();
      ledger.append({
        t: "topup",
        at: now,
        agent: agentName,
        amountMicro: amountMicro.toString(),
        source: "treasury::fund",
        balanceAfterMicro: balanceAfter.toString(),
        txHash,
        from: treasuryAddress,
        to: mode.address,
      });
      const policy = policyStore.load();
      let totalBudgetUsd = policy.totalBudgetUsd;
      if (usd(policy.totalBudgetUsd) < nextNetFunded) {
        totalBudgetUsd = microToUsdNumber(nextNetFunded);
        policyStore.save({ totalBudgetUsd });
        ledger.append({ t: "policy_change", at: now, agent: agentName, field: "totalBudgetUsd", value: totalBudgetUsd });
      }
      const rt = createAgent(stateDir, agentName);
      rt.stopHeartbeat?.();
      return {
        mode: "live",
        agentName,
        from: treasuryAddress,
        to: mode.address,
        amountMicro,
        txHash,
        remainingMicro: allowanceRemaining(rt),
        totalBudgetUsd,
        network: mode.network,
      };
    }

    const rt = createAgent(stateDir, agentName);
    rt.stopHeartbeat?.();
    const treasuryAddress = loadOrCreatePracticeTreasury(rt.chain, stateDir);
    if (rt.chain.balance(treasuryAddress) < amountMicro)
      throw new TreasuryError(
        "insufficient_usdc",
        `practice treasury holds ${fmtUsd(rt.chain.balance(treasuryAddress))}, below ${fmtUsd(amountMicro)}`,
      );
    const txHash = rt.chain.transfer(treasuryAddress, rt.address, amountMicro);
    const totals = ledger.totals(agentName, 0);
    const nextNetFunded = totals.topupsMicro + amountMicro;
    const now = new Date().toISOString();
    ledger.append({
      t: "topup",
      at: now,
      agent: agentName,
      amountMicro: amountMicro.toString(),
      source: "treasury::fund",
      balanceAfterMicro: rt.chain.balance(rt.address).toString(),
      txHash,
      from: treasuryAddress,
      to: rt.address,
    });
    const policy = policyStore.load();
    let totalBudgetUsd = policy.totalBudgetUsd;
    if (usd(policy.totalBudgetUsd) < nextNetFunded) {
      totalBudgetUsd = microToUsdNumber(nextNetFunded);
      policyStore.save({ totalBudgetUsd });
      ledger.append({ t: "policy_change", at: now, agent: agentName, field: "totalBudgetUsd", value: totalBudgetUsd });
    }
    return {
      mode: "practice",
      agentName,
      from: treasuryAddress,
      to: rt.address,
      amountMicro,
      txHash,
      remainingMicro: allowanceRemaining(rt),
      totalBudgetUsd,
    };
  });
}

export async function sweepAgent(opts: SweepOptions): Promise<SweepResult> {
  const sweepAll = opts.amountUsd === undefined || opts.amountUsd === "all";
  if (!sweepAll && (typeof opts.amountUsd !== "number" || !Number.isFinite(opts.amountUsd) || opts.amountUsd <= 0))
    throw new TreasuryError("invalid_amount", `sweep amount must be "all" or a positive dollar amount, got ${String(opts.amountUsd)}`);

  const stateDir = path.resolve(opts.stateDir);
  const agentName = opts.agentName ?? DEFAULT_AGENT_NAME;
  const env = opts.env ?? process.env;
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "allowance.lock");

  return withLock(lockPath, async () => {
    const mode = readMode(stateDir, agentName);
    const ledger = new Ledger(stateDir);
    const policyStore = new PolicyStore(stateDir, agentName);
    const reservations = new ReservationStore(stateDir);
    const channels = new ChannelStore(stateDir);
    const openReservations = reservations.list(agentName);
    const inFlightMicro = openReservations.reduce((s, r) => s + BigInt(r.amountMicro), 0n);
    const escrowedMicro = channels.escrowedMicro(agentName, {
      excludeReservationIds: new Set(openReservations.map((r) => r.id)),
    });
    const encumberedMicro = inFlightMicro + escrowedMicro;

    if (mode.mode === "live") {
      if (!mode.address || !mode.network)
        throw new TreasuryError("unsupported_network", `live agent "${agentName}" is missing a wallet address or network`);
      const fam = family(mode.network);
      if (!fam) throw new TreasuryError("unsupported_network", `unsupported network "${mode.network}"`);

      const resolvedAgent = resolveAgentKey(stateDir, agentName, env, opts.agentKeyEnv);
      const agentKey = opts.agentPrivateKey?.trim() || resolvedAgent.privateKey;
      if (!agentKey)
        throw new TreasuryError(
          "missing_key",
          `sweep needs agent "${agentName}" private key in ${resolvedAgent.keyEnv} (read from env only)`,
        );
      const derivedAgentAddr = await addressFromKey(mode.network, agentKey);
      if (!sameAddress(derivedAgentAddr, mode.address, fam))
        throw new TreasuryError(
          "missing_key",
          `key in ${resolvedAgent.keyEnv} derives ${derivedAgentAddr}, which does not match sub-wallet ${mode.address} for "${agentName}"`,
        );

      const treasuryKeyEnv = assertValidEnvName(opts.treasuryKeyEnv ?? mode.treasuryKeyEnv ?? TREASURY_KEY_ENV);
      const treasuryKey = opts.treasuryPrivateKey?.trim() || env[treasuryKeyEnv]?.trim();
      const treasuryAddress =
        opts.toAddress?.trim() ||
        (treasuryKey ? await addressFromKey(mode.network, treasuryKey) : undefined) ||
        mode.treasuryAddress;
      if (!treasuryAddress)
        throw new TreasuryError(
          "missing_key",
          `sweep needs a Treasury destination: set ${treasuryKeyEnv} or pass --to <treasury-address>`,
        );
      if (sameAddress(treasuryAddress, mode.address, fam))
        throw new TreasuryError(
          "same_wallet",
          `treasury (${treasuryAddress}) and agent "${agentName}" share the same address; cannot sweep to self`,
        );

      const rpcUrl = resolveRpc(mode, opts.rpcUrl);
      const currentBalance = await (opts.readBalance ?? readLiveUsdcBalance)({
        network: mode.network,
        rpcUrl,
        address: mode.address,
      });
      const sweepableMicro = currentBalance > encumberedMicro ? currentBalance - encumberedMicro : 0n;
      const amountMicro = sweepAll ? sweepableMicro : usd(opts.amountUsd as number);
      if (amountMicro <= 0n) {
        if (encumberedMicro > 0n && currentBalance > 0n)
          throw new TreasuryError(
            "funds_encumbered",
            `all ${fmtUsd(currentBalance)} in "${agentName}" is locked in open reservations or escrow channels (${fmtUsd(encumberedMicro)})`,
          );
        throw new TreasuryError("insufficient_usdc", `agent "${agentName}" holds $0.00 sweepable USDC on ${mode.network}`);
      }
      if (amountMicro > currentBalance)
        throw new TreasuryError(
          "insufficient_usdc",
          `agent "${agentName}" holds ${fmtUsd(currentBalance)} USDC on ${mode.network}, below ${fmtUsd(amountMicro)}`,
        );
      if (amountMicro > sweepableMicro)
        throw new TreasuryError(
          "funds_encumbered",
          `cannot sweep ${fmtUsd(amountMicro)}: ${fmtUsd(encumberedMicro)} is locked in reservations/escrow (max sweepable ${fmtUsd(sweepableMicro)})`,
        );

      const runTransfer = opts.transfer ?? executeLiveTransfer;
      const { txHash, relayedByTreasury } = await runTransfer({
        direction: "sweep",
        network: mode.network,
        rpcUrl,
        from: mode.address,
        to: treasuryAddress,
        amountMicro,
        senderKey: agentKey,
        relayKey: treasuryKey,
      });

      const totals = ledger.totals(agentName, 0);
      const nextNetFunded = totals.topupsMicro > amountMicro ? totals.topupsMicro - amountMicro : 0n;
      const balanceAfter = currentBalance > amountMicro ? currentBalance - amountMicro : 0n;
      const now = new Date().toISOString();
      ledger.append({
        t: "sweep",
        at: now,
        agent: agentName,
        amountMicro: amountMicro.toString(),
        from: mode.address,
        to: treasuryAddress,
        txHash,
        balanceAfterMicro: balanceAfter.toString(),
      });
      const policy = policyStore.load();
      let totalBudgetUsd = policy.totalBudgetUsd;
      const syncedUsd = microToUsdNumber(nextNetFunded);
      if (policy.totalBudgetUsd > syncedUsd) {
        totalBudgetUsd = syncedUsd;
        policyStore.save({ totalBudgetUsd });
        ledger.append({ t: "policy_change", at: now, agent: agentName, field: "totalBudgetUsd", value: totalBudgetUsd });
      }
      const rt = createAgent(stateDir, agentName);
      rt.stopHeartbeat?.();
      return {
        mode: "live",
        agentName,
        from: mode.address,
        to: treasuryAddress,
        amountMicro,
        txHash,
        remainingMicro: allowanceRemaining(rt),
        totalBudgetUsd,
        relayedByTreasury: Boolean(relayedByTreasury),
        network: mode.network,
      };
    }

    const rt = createAgent(stateDir, agentName);
    rt.stopHeartbeat?.();
    const treasuryAddress = opts.toAddress?.trim() || loadOrCreatePracticeTreasury(rt.chain, stateDir);
    const currentBalance = rt.chain.balance(rt.address);
    const sweepableMicro = currentBalance > encumberedMicro ? currentBalance - encumberedMicro : 0n;
    const amountMicro = sweepAll ? sweepableMicro : usd(opts.amountUsd as number);
    if (amountMicro <= 0n) {
      if (encumberedMicro > 0n && currentBalance > 0n)
        throw new TreasuryError(
          "funds_encumbered",
          `all ${fmtUsd(currentBalance)} in "${agentName}" is locked in open reservations or escrow channels`,
        );
      throw new TreasuryError("insufficient_usdc", `agent "${agentName}" holds $0.00 sweepable balance`);
    }
    if (amountMicro > currentBalance)
      throw new TreasuryError("insufficient_usdc", `agent "${agentName}" holds ${fmtUsd(currentBalance)}, below ${fmtUsd(amountMicro)}`);
    if (amountMicro > sweepableMicro)
      throw new TreasuryError(
        "funds_encumbered",
        `cannot sweep ${fmtUsd(amountMicro)}: ${fmtUsd(encumberedMicro)} is locked in reservations/escrow (max sweepable ${fmtUsd(sweepableMicro)})`,
      );

    const txHash = rt.chain.transfer(rt.address, treasuryAddress, amountMicro);
    const totals = ledger.totals(agentName, 0);
    const nextNetFunded = totals.topupsMicro > amountMicro ? totals.topupsMicro - amountMicro : 0n;
    const now = new Date().toISOString();
    ledger.append({
      t: "sweep",
      at: now,
      agent: agentName,
      amountMicro: amountMicro.toString(),
      from: rt.address,
      to: treasuryAddress,
      txHash,
      balanceAfterMicro: rt.chain.balance(rt.address).toString(),
    });
    const policy = policyStore.load();
    let totalBudgetUsd = policy.totalBudgetUsd;
    const syncedUsd = microToUsdNumber(nextNetFunded);
    if (policy.totalBudgetUsd > syncedUsd) {
      totalBudgetUsd = syncedUsd;
      policyStore.save({ totalBudgetUsd });
      ledger.append({ t: "policy_change", at: now, agent: agentName, field: "totalBudgetUsd", value: totalBudgetUsd });
    }
    return {
      mode: "practice",
      agentName,
      from: rt.address,
      to: treasuryAddress,
      amountMicro,
      txHash,
      remainingMicro: allowanceRemaining(rt),
      totalBudgetUsd,
      relayedByTreasury: false,
    };
  });
}
