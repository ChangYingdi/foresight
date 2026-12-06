import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as fs from "fs";

// ---------------------------------------------------------------------------
// Instruction encoding: the on-chain program is a native Rust program that
// deserialises its input with borsh, so enum variant tags are a single u8,
// strings are u32-length-prefixed, and integers are little-endian.
// ---------------------------------------------------------------------------

function tag(n: number): Buffer {
  return Buffer.from([n]);
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}
function i64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(n);
  return b;
}

export interface MarketAddresses {
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
}

export function deriveMarket(
  programId: PublicKey,
  authority: PublicKey,
  marketId: bigint
): MarketAddresses {
  const idBuf = u64(marketId);
  const [market] = PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), idBuf],
    programId
  );
  const sub = (seed: string) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from(seed), market.toBuffer()],
      programId
    )[0];
  return {
    market,
    yesMint: sub("yes"),
    noMint: sub("no"),
    vault: sub("vault"),
    poolYes: sub("pool_yes"),
    poolNo: sub("pool_no"),
  };
}

export function createMarketIx(
  programId: PublicKey,
  authority: PublicKey,
  addrs: MarketAddresses,
  collateralMint: PublicKey,
  marketId: bigint,
  question: string,
  endTime: bigint
): TransactionInstruction {
  const q = Buffer.from(question, "utf8");
  const data = Buffer.concat([
    tag(0),
    u64(marketId),
    u32(q.length),
    q,
    i64(endTime),
  ]);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: addrs.market, isSigner: false, isWritable: true },
      { pubkey: collateralMint, isSigner: false, isWritable: false },
      { pubkey: addrs.yesMint, isSigner: false, isWritable: true },
      { pubkey: addrs.noMint, isSigner: false, isWritable: true },
      { pubkey: addrs.vault, isSigner: false, isWritable: true },
      { pubkey: addrs.poolYes, isSigner: false, isWritable: true },
      { pubkey: addrs.poolNo, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function seedLiquidityIx(
  programId: PublicKey,
  authority: PublicKey,
  addrs: MarketAddresses,
  authorityCollateral: PublicKey,
  amount: bigint
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: addrs.market, isSigner: false, isWritable: true },
      { pubkey: authorityCollateral, isSigner: false, isWritable: true },
      { pubkey: addrs.vault, isSigner: false, isWritable: true },
      { pubkey: addrs.yesMint, isSigner: false, isWritable: true },
      { pubkey: addrs.noMint, isSigner: false, isWritable: true },
      { pubkey: addrs.poolYes, isSigner: false, isWritable: true },
      { pubkey: addrs.poolNo, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([tag(1), u64(amount)]),
  });
}

export function mintSetIx(
  programId: PublicKey,
  user: PublicKey,
  addrs: MarketAddresses,
  userCollateral: PublicKey,
  userYes: PublicKey,
  userNo: PublicKey,
  amount: bigint
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: addrs.market, isSigner: false, isWritable: false },
      { pubkey: userCollateral, isSigner: false, isWritable: true },
      { pubkey: addrs.vault, isSigner: false, isWritable: true },
      { pubkey: addrs.yesMint, isSigner: false, isWritable: true },
      { pubkey: addrs.noMint, isSigner: false, isWritable: true },
      { pubkey: userYes, isSigner: false, isWritable: true },
      { pubkey: userNo, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([tag(2), u64(amount)]),
  });
}

export function redeemSetIx(
  programId: PublicKey,
  user: PublicKey,
  addrs: MarketAddresses,
  userCollateral: PublicKey,
  userYes: PublicKey,
  userNo: PublicKey,
  amount: bigint
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: addrs.market, isSigner: false, isWritable: false },
      { pubkey: userYes, isSigner: false, isWritable: true },
      { pubkey: userNo, isSigner: false, isWritable: true },
      { pubkey: addrs.yesMint, isSigner: false, isWritable: true },
      { pubkey: addrs.noMint, isSigner: false, isWritable: true },
      { pubkey: addrs.vault, isSigner: false, isWritable: true },
      { pubkey: userCollateral, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([tag(3), u64(amount)]),
  });
}

export const SIDE_SELL_YES = 0;
export const SIDE_SELL_NO = 1;

export function swapIx(
  programId: PublicKey,
  user: PublicKey,
  addrs: MarketAddresses,
  userYes: PublicKey,
  userNo: PublicKey,
  side: number,
  amountIn: bigint,
  minOut: bigint
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: addrs.market, isSigner: false, isWritable: false },
      { pubkey: userYes, isSigner: false, isWritable: true },
      { pubkey: userNo, isSigner: false, isWritable: true },
      { pubkey: addrs.poolYes, isSigner: false, isWritable: true },
      { pubkey: addrs.poolNo, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      tag(4),
      Buffer.from([side]),
      u64(amountIn),
      u64(minOut),
    ]),
  });
}

export function resolveIx(
  programId: PublicKey,
  authority: PublicKey,
  market: PublicKey,
  outcome: number
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([tag(5), Buffer.from([outcome])]),
  });
}

export function claimIx(
  programId: PublicKey,
  user: PublicKey,
  addrs: MarketAddresses,
  userCollateral: PublicKey,
  userYes: PublicKey,
  userNo: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: addrs.market, isSigner: false, isWritable: false },
      { pubkey: userYes, isSigner: false, isWritable: true },
      { pubkey: userNo, isSigner: false, isWritable: true },
      { pubkey: addrs.yesMint, isSigner: false, isWritable: true },
      { pubkey: addrs.noMint, isSigner: false, isWritable: true },
      { pubkey: addrs.vault, isSigner: false, isWritable: true },
      { pubkey: userCollateral, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: tag(6),
  });
}

// ---------------------------------------------------------------------------
// State reading. The on-chain layout is borsh, field order fixed by the
// Rust struct in program/src/lib.rs.
// ---------------------------------------------------------------------------

export interface MarketState {
  authority: PublicKey;
  marketId: bigint;
  endTime: bigint;
  state: number;
  outcome: number;
  feeBps: number;
  question: string;
}

export function parseMarket(data: Buffer): MarketState {
  const pk = (off: number) => new PublicKey(data.subarray(off, off + 32));
  const qLen = data.readUInt32LE(245);
  return {
    authority: pk(0),
    marketId: data.readBigUInt64LE(32),
    endTime: data.readBigInt64LE(232),
    state: data[240],
    outcome: data[241],
    feeBps: data.readUInt16LE(242),
    question: data.subarray(249, 249 + qLen).toString("utf8"),
  };
}

// ---------------------------------------------------------------------------
// Small helpers shared by the scripts
// ---------------------------------------------------------------------------

export function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(path, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

export async function send(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  extraSigners: Keypair[] = [],
  label = ""
): Promise<string> {
  const tx = new Transaction().add(...ixs);
  const sig = await conn.sendTransaction(tx, [payer, ...extraSigners], {
    preflightCommitment: "confirmed",
  });
  await conn.confirmTransaction(sig, "confirmed");
  if (label) console.log(`  ${label}: ${sig}`);
  return sig;
}

/** Implied probability of YES from pool reserves: R_no / (R_yes + R_no). */
export function impliedYesPrice(reserveYes: bigint, reserveNo: bigint): number {
  const y = Number(reserveYes);
  const n = Number(reserveNo);
  if (y + n === 0) return 0.5;
  return n / (y + n);
}
