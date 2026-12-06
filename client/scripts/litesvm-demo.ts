/**
 * Full lifecycle run of the Foresight program inside LiteSVM.
 *
 * Why this exists: this sandbox blocks the UDP traffic a local validator
 * needs, and the public devnet RPC faucet closed in December 2026, so the
 * fastest reliable way to execute the real compiled program end to end on
 * this machine is in-process. LiteSVM runs the actual BPF bytecode with
 * the real SPL Token program — the same instructions the devnet demo
 * (scripts/demo.ts) sends, only the transport differs.
 *
 *   npm run litesvm
 *
 * Every step asserts its result; the process exits non-zero on failure.
 */
import { LiteSVM, Clock, FailedTransactionMetadata } from "litesvm";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  createInitializeAccountInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";
import {
  claimIx,
  createMarketIx,
  deriveMarket,
  impliedYesPrice,
  mintSetIx,
  resolveIx,
  seedLiquidityIx,
  swapIx,
  SIDE_SELL_NO,
  SIDE_SELL_YES,
} from "../src/market";

const UNIT = 1_000_000n;
const whole = (n: bigint) => Number(n) / Number(UNIT);
const T0 = 1_767_225_600n; // 2026-01-01T00:00:00Z, arbitrary fixed start

function toKitIx(
  ix: TransactionInstruction,
  signers: Map<string, KeyPairSigner>
): Instruction {
  return {
    programAddress: address(ix.programId.toBase58()),
    accounts: ix.keys.map((k) => {
      const role = k.isSigner
        ? k.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : k.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY;
      const base = { address: address(k.pubkey.toBase58()), role };
      const signer = k.isSigner ? signers.get(k.pubkey.toBase58()) : undefined;
      return signer ? { ...base, signer } : base;
    }) as Instruction["accounts"],
    data: new Uint8Array(ix.data),
  };
}

async function signerOf(kp: Keypair): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(kp.secretKey);
}

class Runner {
  svm = new LiteSVM();
  signers = new Map<string, KeyPairSigner>();

  async register(kp: Keypair) {
    this.signers.set(kp.publicKey.toBase58(), await signerOf(kp));
  }
  signer(kp: Keypair): KeyPairSigner {
    return this.signers.get(kp.publicKey.toBase58())!;
  }

  async send(feePayer: Keypair, ixs: TransactionInstruction[], label: string) {
    const kitIxs = ixs.map((ix) => toKitIx(ix, this.signers));
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(this.signer(feePayer), m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: this.svm.latestBlockhash(), lastValidBlockHeight: 10_000n },
          m
        ),
      (m) => appendTransactionMessageInstructions(kitIxs, m)
    );
    const signed = await signTransactionMessageWithSigners(msg);
    const res = this.svm.sendTransaction(signed);
    if (res instanceof FailedTransactionMetadata) {
      console.error(`\nFAILED: ${label}`);
      console.error("  err:", res.err().toString());
      for (const line of res.meta().logs()) console.error("  log:", line);
      throw new Error(`transaction failed: ${label}`);
    }
    const logs = res.logs().filter((l) => l.includes("Program log:"));
    console.log(`  ok: ${label}${logs.length ? " — " + logs.join(" | ") : ""}`);
    return res;
  }

  tokenBalance(acct: PublicKey): bigint {
    const a = this.svm.getAccount(address(acct.toBase58()));
    if (!a.exists) return 0n;
    const data = a.data;
    return new DataView(data.buffer, data.byteOffset + 64, 8).getBigUint64(0, true);
  }

  setTime(unix: bigint) {
    const c = this.svm.getClock();
    this.svm.setClock(
      new Clock(c.slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, unix)
    );
  }
}

async function main() {
  const root = path.join(__dirname, "../..");
  const programId = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(
        fs.readFileSync(
          path.join(root, "program/target/deploy/foresight_market-keypair.json"),
          "utf8"
        )
      )
    )
  ).publicKey;

  const load = (name: string) =>
    Keypair.fromSecretKey(
      Uint8Array.from(
        JSON.parse(fs.readFileSync(path.join(root, "keys", name), "utf8"))
      )
    );
  const authority = load("authority.json");
  const alice = load("alice.json");
  const bob = load("bob.json");

  const r = new Runner();
  r.svm.addProgramFromFile(
    address(programId.toBase58()),
    path.join(root, "program/target/deploy/foresight_market.so")
  );
  for (const kp of [authority, alice, bob]) {
    await r.register(kp);
    r.svm.airdrop(address(kp.publicKey.toBase58()), lamports(100_000_000_000n));
  }
  r.setTime(T0);
  console.log(`program: ${programId.toBase58()}`);
  console.log("funded authority/alice/bob with 100 SOL each (in-process)");

  const rent = (space: number) =>
    r.svm.minimumBalanceForRentExemption(BigInt(space));

  async function newTokenAccount(owner: PublicKey, mint: PublicKey, payer: Keypair) {
    const acct = Keypair.generate();
    await r.register(acct);
    const create = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: acct.publicKey,
      space: 165,
      lamports: Number(rent(165)),
      programId: TOKEN_PROGRAM_ID,
    });
    await r.send(
      payer,
      [create, createInitializeAccountInstruction(acct.publicKey, mint, owner)],
      `token account for ${owner.toBase58().slice(0, 8)}…`
    );
    return acct.publicKey;
  }

  // -- collateral mint (stand-in stablecoin, 6 decimals)
  console.log("\n1. collateral mint + funding");
  const mint = Keypair.generate();
  await r.register(mint);
  const createMint = SystemProgram.createAccount({
    fromPubkey: authority.publicKey,
    newAccountPubkey: mint.publicKey,
    space: 82,
    lamports: Number(rent(82)),
    programId: TOKEN_PROGRAM_ID,
  });
  await r.send(
    authority,
    [
      createMint,
      createInitializeMintInstruction(mint.publicKey, 6, authority.publicKey, null),
    ],
    "create collateral mint"
  );
  const collateralMint = mint.publicKey;

  const wallets = new Map<string, PublicKey>();
  for (const [name, kp] of [
    ["authority", authority],
    ["alice", alice],
    ["bob", bob],
  ] as const) {
    const acct = await newTokenAccount(kp.publicKey, collateralMint, authority);
    wallets.set(`${name}-collateral`, acct);
    await r.send(
      authority,
      [createMintToInstruction(collateralMint, acct, authority.publicKey, 10_000n * UNIT)],
      `mint 10,000 collateral to ${name}`
    );
  }

  // -- market
  console.log("\n2. create market (ends at T0+600s)");
  const marketId = 42n;
  const question = "Will SOL close above $250 this week?";
  const addrs = deriveMarket(programId, authority.publicKey, marketId);
  await r.send(
    authority,
    [
      createMarketIx(
        programId,
        authority.publicKey,
        addrs,
        collateralMint,
        marketId,
        question,
        T0 + 600n
      ),
    ],
    "create_market"
  );
  console.log(`   market: ${addrs.market.toBase58()}`);

  const traderAccts = new Map<string, PublicKey>();
  for (const [name, kp] of [
    ["alice", alice],
    ["bob", bob],
  ] as const) {
    traderAccts.set(`${name}-yes`, await newTokenAccount(kp.publicKey, addrs.yesMint, authority));
    traderAccts.set(`${name}-no`, await newTokenAccount(kp.publicKey, addrs.noMint, authority));
  }

  const price = () => {
    const ry = r.tokenBalance(addrs.poolYes);
    const rn = r.tokenBalance(addrs.poolNo);
    return { ry, rn, p: impliedYesPrice(ry, rn) };
  };

  console.log("\n3. seed liquidity: 1,000 sets");
  await r.send(
    authority,
    [
      seedLiquidityIx(
        programId,
        authority.publicKey,
        addrs,
        wallets.get("authority-collateral")!,
        1_000n * UNIT
      ),
    ],
    "seed_liquidity"
  );
  let s = price();
  console.log(`   pool YES=${whole(s.ry)} NO=${whole(s.rn)} implied YES=${s.p.toFixed(3)}`);
  if (s.p !== 0.5) throw new Error("fresh pool should price YES at 0.500");

  console.log("\n4. alice: mint 200 sets, sell 200 NO (long YES)");
  await r.send(
    alice,
    [
      mintSetIx(
        programId,
        alice.publicKey,
        addrs,
        wallets.get("alice-collateral")!,
        traderAccts.get("alice-yes")!,
        traderAccts.get("alice-no")!,
        200n * UNIT
      ),
    ],
    "alice mint_set"
  );
  await r.send(
    alice,
    [
      swapIx(
        programId,
        alice.publicKey,
        addrs,
        traderAccts.get("alice-yes")!,
        traderAccts.get("alice-no")!,
        SIDE_SELL_NO,
        200n * UNIT,
        0n
      ),
    ],
    "alice swap NO->YES"
  );
  s = price();
  const aliceYes = r.tokenBalance(traderAccts.get("alice-yes")!);
  console.log(`   pool YES=${whole(s.ry)} NO=${whole(s.rn)} implied YES=${s.p.toFixed(3)}`);
  console.log(`   alice YES=${whole(aliceYes)} NO=${whole(r.tokenBalance(traderAccts.get("alice-no")!))}`);
  if (!(s.p > 0.5)) throw new Error("buying YES should push the YES price up");
  if (aliceYes !== 365_275_459n) throw new Error(`alice should hold 365.275459 YES, holds ${whole(aliceYes)}`);

  console.log("\n5. bob: mint 300 sets, sell 300 YES (long NO)");
  await r.send(
    bob,
    [
      mintSetIx(
        programId,
        bob.publicKey,
        addrs,
        wallets.get("bob-collateral")!,
        traderAccts.get("bob-yes")!,
        traderAccts.get("bob-no")!,
        300n * UNIT
      ),
    ],
    "bob mint_set"
  );
  await r.send(
    bob,
    [
      swapIx(
        programId,
        bob.publicKey,
        addrs,
        traderAccts.get("bob-yes")!,
        traderAccts.get("bob-no")!,
        SIDE_SELL_YES,
        300n * UNIT,
        0n
      ),
    ],
    "bob swap YES->NO"
  );
  s = price();
  console.log(`   pool YES=${whole(s.ry)} NO=${whole(s.rn)} implied YES=${s.p.toFixed(3)}`);
  if (!(s.p < 0.589 && s.p > 0.4)) throw new Error(`unexpected price after bob's trade: ${s.p}`);

  console.log("\n6. warp past the deadline, resolve YES");
  r.setTime(T0 + 3600n);
  await r.send(
    authority,
    [resolveIx(programId, authority.publicKey, addrs.market, 1)],
    "resolve YES"
  );

  console.log("\n7. claims");
  const before = r.tokenBalance(wallets.get("alice-collateral")!);
  await r.send(
    alice,
    [
      claimIx(
        programId,
        alice.publicKey,
        addrs,
        wallets.get("alice-collateral")!,
        traderAccts.get("alice-yes")!,
        traderAccts.get("alice-no")!
      ),
    ],
    "alice claim"
  );
  const after = r.tokenBalance(wallets.get("alice-collateral")!);
  console.log(`   alice collateral ${whole(before)} -> ${whole(after)}`);
  if (after - before !== 365_275_459n)
    throw new Error(`alice should be paid exactly 365.275459, got ${whole(after - before)}`);

  let bobFailed = false;
  try {
    await r.send(
      bob,
      [
        claimIx(
          programId,
          bob.publicKey,
          addrs,
          wallets.get("bob-collateral")!,
          traderAccts.get("bob-yes")!,
          traderAccts.get("bob-no")!
        ),
      ],
      "bob claim (expected to fail)"
    );
  } catch {
    bobFailed = true;
    console.log("   bob claim failed as expected (no winning shares)");
  }
  if (!bobFailed) throw new Error("bob's claim should have failed");

  console.log("\nALL CHECKS PASSED: create -> seed -> trade both ways -> resolve -> winner paid 1:1, loser rejected.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
