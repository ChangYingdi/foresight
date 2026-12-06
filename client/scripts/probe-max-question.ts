/**
 * Boundary probe for REVIEW-2 finding M1.
 *
 * Creates a market whose question is exactly MAX_QUESTION_LEN (160)
 * bytes — the case that used to overflow the 400-byte market account
 * (borsh worst case is 409 bytes) and panic in save_market. Asserts the
 * transaction now succeeds, the account is 416 bytes, the question
 * round-trips byte-for-byte, and the market is usable (seed works).
 *
 *   npx ts-node scripts/probe-max-question.ts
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
  createMarketIx,
  deriveMarket,
  parseMarket,
  seedLiquidityIx,
} from "../src/market";

const UNIT = 1_000_000n;
const T0 = 1_767_225_600n; // 2026-01-01T00:00:00Z, same fixed start as the demo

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
  const authority = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(fs.readFileSync(path.join(root, "keys", "authority.json"), "utf8"))
    )
  );

  const svm = new LiteSVM();
  const signers = new Map<string, KeyPairSigner>();
  const register = async (kp: Keypair) =>
    signers.set(
      kp.publicKey.toBase58(),
      await createKeyPairSignerFromBytes(kp.secretKey)
    );
  await register(authority);
  svm.addProgramFromFile(
    address(programId.toBase58()),
    path.join(root, "program/target/deploy/foresight_market.so")
  );
  svm.airdrop(address(authority.publicKey.toBase58()), lamports(100_000_000_000n));
  const clock = svm.getClock();
  svm.setClock(
    new Clock(clock.slot, clock.epochStartTimestamp, clock.epoch, clock.leaderScheduleEpoch, T0)
  );

  async function send(feePayer: Keypair, ixs: TransactionInstruction[], label: string) {
    const kitIxs = ixs.map((ix) => toKitIx(ix, signers));
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signers.get(feePayer.publicKey.toBase58())!, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 10_000n },
          m
        ),
      (m) => appendTransactionMessageInstructions(kitIxs, m)
    );
    const signed = await signTransactionMessageWithSigners(msg);
    const res = svm.sendTransaction(signed);
    if (res instanceof FailedTransactionMetadata) {
      console.error(`FAILED: ${label}`);
      console.error("  err:", res.err().toString());
      for (const line of res.meta().logs()) console.error("  log:", line);
      throw new Error(`transaction failed: ${label}`);
    }
    console.log(`  ok: ${label}`);
    return res;
  }

  const rent = (space: number) => svm.minimumBalanceForRentExemption(BigInt(space));

  // collateral mint (stand-in stablecoin, 6 decimals) + authority wallet
  const mint = Keypair.generate();
  await register(mint);
  await send(
    authority,
    [
      SystemProgram.createAccount({
        fromPubkey: authority.publicKey,
        newAccountPubkey: mint.publicKey,
        space: 82,
        lamports: Number(rent(82)),
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMintInstruction(mint.publicKey, 6, authority.publicKey, null),
    ],
    "create collateral mint"
  );
  const collateralMint = mint.publicKey;

  const wallet = Keypair.generate();
  await register(wallet);
  await send(
    authority,
    [
      SystemProgram.createAccount({
        fromPubkey: authority.publicKey,
        newAccountPubkey: wallet.publicKey,
        space: 165,
        lamports: Number(rent(165)),
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeAccountInstruction(wallet.publicKey, collateralMint, authority.publicKey),
      createMintToInstruction(collateralMint, wallet.publicKey, authority.publicKey, 10_000n * UNIT),
    ],
    "authority collateral wallet + 10,000 funding"
  );

  // exactly 160 bytes of question text
  const base =
    "Will the home team win the championship final by more than ten points this season?";
  const question = base + " ".repeat(160 - Buffer.byteLength(base, "utf8") - 1) + "?";
  const qBytes = Buffer.byteLength(question, "utf8");
  console.log(`question byte length: ${qBytes}`);
  if (qBytes !== 160) throw new Error(`probe question must be 160 bytes, is ${qBytes}`);

  const marketId = 160n;
  const addrs = deriveMarket(programId, authority.publicKey, marketId);
  await send(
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
    "create_market with 160-byte question (used to panic pre-fix)"
  );
  console.log(`   market: ${addrs.market.toBase58()}`);

  const acct = svm.getAccount(address(addrs.market.toBase58()));
  if (!acct.exists) throw new Error("market account missing after creation");
  console.log(`   market account size: ${acct.data.length} bytes`);
  if (acct.data.length !== 416)
    throw new Error(`market account should be 416 bytes, is ${acct.data.length}`);

  const parsed = parseMarket(Buffer.from(acct.data));
  if (parsed.question !== question)
    throw new Error(`question did not round-trip:\n  sent: ${question}\n  read: ${parsed.question}`);
  if (parsed.state !== 0) throw new Error(`market should be OPEN (0), is ${parsed.state}`);
  console.log("   question round-trips byte-for-byte; state OPEN");

  // the max-length market is fully usable: seed it
  await send(
    authority,
    [seedLiquidityIx(programId, authority.publicKey, addrs, wallet.publicKey, 10n * UNIT)],
    "seed_liquidity 10 sets on the 160-byte-question market"
  );

  console.log("\nPROBE PASSED: 160-byte question creates, stores and trades without panic.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
