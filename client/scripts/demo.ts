/**
 * End-to-end demo of the Foresight prediction market.
 *
 *   npm run demo
 *
 * Env:
 *   RPC_URL          default http://127.0.0.1:8899 (local validator)
 *   PROGRAM_ID       deployed program id (required)
 *   KEYS_DIR         default ../keys
 *   MARKET_SECONDS   how long the demo market stays open, default 120
 *
 * The script plays every role: market authority, two traders with opposite
 * views, and finally the claim step after resolution. It prints balances
 * and the pool's implied YES price at each step, plus every tx signature.
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import * as path from "path";
import {
  claimIx,
  createMarketIx,
  deriveMarket,
  impliedYesPrice,
  loadKeypair,
  mintSetIx,
  parseMarket,
  resolveIx,
  seedLiquidityIx,
  send,
  swapIx,
  SIDE_SELL_NO,
  SIDE_SELL_YES,
} from "../src/market";

const UNIT = 1_000_000n; // collateral has 6 decimals, like USDC
const whole = (n: bigint) => Number(n) / Number(UNIT);

async function balance(
  conn: Connection,
  acct: PublicKey
): Promise<bigint> {
  try {
    return (await getAccount(conn, acct)).amount;
  } catch {
    return 0n;
  }
}

async function main() {
  const rpc = process.env.RPC_URL ?? "http://127.0.0.1:8899";
  const programId = new PublicKey(process.env.PROGRAM_ID ?? "");
  const keysDir = process.env.KEYS_DIR ?? path.join(__dirname, "../../keys");
  const marketSeconds = Number(process.env.MARKET_SECONDS ?? "120");

  const conn = new Connection(rpc, "confirmed");
  const authority = loadKeypair(path.join(keysDir, "authority.json"));
  const alice = loadKeypair(path.join(keysDir, "alice.json"));
  const bob = loadKeypair(path.join(keysDir, "bob.json"));

  console.log(`RPC: ${rpc}`);
  console.log(`Program: ${programId.toBase58()}`);
  console.log(`Authority: ${authority.publicKey.toBase58()}`);

  // -- collateral: a stand-in stablecoin we mint ourselves on this cluster
  console.log("\n1. Creating test collateral (6 decimals, USDC-style)");
  const collateralMint = await createMint(
    conn,
    authority,
    authority.publicKey,
    null,
    6
  );
  console.log(`   collateral mint: ${collateralMint.toBase58()}`);

  const accounts = new Map<string, PublicKey>();
  for (const [name, kp] of [
    ["authority", authority],
    ["alice", alice],
    ["bob", bob],
    ["mm", loadKeypair(path.join(keysDir, "mm.json"))],
  ] as const) {
    const ata = await getOrCreateAssociatedTokenAccount(
      conn,
      authority,
      collateralMint,
      kp.publicKey
    );
    accounts.set(`${name}-collateral`, ata.address);
    await mintTo(
      conn,
      authority,
      collateralMint,
      ata.address,
      authority,
      10_000n * UNIT
    );
    console.log(`   funded ${name} with 10,000 test collateral`);
  }

  // -- the market
  console.log("\n2. Creating market");
  const marketId = BigInt(Date.now());
  const question = "Will SOL close above $250 this week?";
  const endTime = BigInt(Math.floor(Date.now() / 1000) + marketSeconds);
  const addrs = deriveMarket(programId, authority.publicKey, marketId);
  await send(
    conn,
    authority,
    [
      createMarketIx(
        programId,
        authority.publicKey,
        addrs,
        collateralMint,
        marketId,
        question,
        endTime
      ),
    ],
    [],
    "create_market"
  );
  console.log(`   market: ${addrs.market.toBase58()}`);
  console.log(`   question: "${question}"`);
  console.log(`   ends in ${marketSeconds}s`);

  // YES/NO accounts for both traders
  for (const [name, kp] of [
    ["alice", alice],
    ["bob", bob],
  ] as const) {
    for (const [kind, mint] of [
      ["yes", addrs.yesMint],
      ["no", addrs.noMint],
    ] as const) {
      const ata = await getOrCreateAssociatedTokenAccount(
        conn,
        authority,
        mint,
        kp.publicKey
      );
      accounts.set(`${name}-${kind}`, ata.address);
    }
  }

  const price = async () => {
    const ry = await balance(conn, addrs.poolYes);
    const rn = await balance(conn, addrs.poolNo);
    return { ry, rn, p: impliedYesPrice(ry, rn) };
  };

  // -- seed the pool 50/50
  console.log("\n3. Seeding liquidity: 1,000 sets into the pool");
  await send(
    conn,
    authority,
    [
      seedLiquidityIx(
        programId,
        authority.publicKey,
        addrs,
        accounts.get("authority-collateral")!,
        1_000n * UNIT
      ),
    ],
    [],
    "seed_liquidity"
  );
  let s = await price();
  console.log(
    `   pool YES=${whole(s.ry)} NO=${whole(s.rn)}  implied YES price = ${s.p.toFixed(3)}`
  );

  // -- Alice backs YES: mint sets, then sell the NO leg into the pool
  console.log("\n4. Alice mints 200 sets and sells her 200 NO into the pool (she is long YES)");
  await send(
    conn,
    alice,
    [
      mintSetIx(
        programId,
        alice.publicKey,
        addrs,
        accounts.get("alice-collateral")!,
        accounts.get("alice-yes")!,
        accounts.get("alice-no")!,
        200n * UNIT
      ),
    ],
    [],
    "alice mint_set"
  );
  await send(
    conn,
    alice,
    [
      swapIx(
        programId,
        alice.publicKey,
        addrs,
        accounts.get("alice-yes")!,
        accounts.get("alice-no")!,
        SIDE_SELL_NO,
        200n * UNIT,
        0n
      ),
    ],
    [],
    "alice swap NO->YES"
  );
  s = await price();
  console.log(
    `   pool YES=${whole(s.ry)} NO=${whole(s.rn)}  implied YES price = ${s.p.toFixed(3)}`
  );
  console.log(
    `   alice holds YES=${whole(await balance(conn, accounts.get("alice-yes")!))} NO=${whole(await balance(conn, accounts.get("alice-no")!))}`
  );

  // -- Bob takes the other side
  console.log("\n5. Bob mints 300 sets and sells his 300 YES into the pool (he is long NO)");
  await send(
    conn,
    bob,
    [
      mintSetIx(
        programId,
        bob.publicKey,
        addrs,
        accounts.get("bob-collateral")!,
        accounts.get("bob-yes")!,
        accounts.get("bob-no")!,
        300n * UNIT
      ),
    ],
    [],
    "bob mint_set"
  );
  await send(
    conn,
    bob,
    [
      swapIx(
        programId,
        bob.publicKey,
        addrs,
        accounts.get("bob-yes")!,
        accounts.get("bob-no")!,
        SIDE_SELL_YES,
        300n * UNIT,
        0n
      ),
    ],
    [],
    "bob swap YES->NO"
  );
  s = await price();
  console.log(
    `   pool YES=${whole(s.ry)} NO=${whole(s.rn)}  implied YES price = ${s.p.toFixed(3)}`
  );
  console.log(
    `   bob holds YES=${whole(await balance(conn, accounts.get("bob-yes")!))} NO=${whole(await balance(conn, accounts.get("bob-no")!))}`
  );

  // -- wait for the deadline, then resolve
  const waitMs = Number(endTime) * 1000 - Date.now() + 3000;
  console.log(`\n6. Waiting ${Math.ceil(waitMs / 1000)}s for the market to end...`);
  await new Promise((r) => setTimeout(r, Math.max(waitMs, 0)));
  await send(
    conn,
    authority,
    [resolveIx(programId, authority.publicKey, addrs.market, 1)],
    [],
    "resolve YES"
  );
  const state = parseMarket(
    (await conn.getAccountInfo(addrs.market))!.data as Buffer
  );
  console.log(`   market state=${state.state} outcome=${state.outcome} (1 = YES)`);

  // -- claims
  console.log("\n7. Claims");
  const aliceBefore = await balance(conn, accounts.get("alice-collateral")!);
  await send(
    conn,
    alice,
    [
      claimIx(
        programId,
        alice.publicKey,
        addrs,
        accounts.get("alice-collateral")!,
        accounts.get("alice-yes")!,
        accounts.get("alice-no")!
      ),
    ],
    [],
    "alice claim"
  );
  const aliceAfter = await balance(conn, accounts.get("alice-collateral")!);
  console.log(
    `   alice collateral ${whole(aliceBefore)} -> ${whole(aliceAfter)} (paid 1:1 for her YES shares)`
  );

  try {
    await send(
      conn,
      bob,
      [
        claimIx(
          programId,
          bob.publicKey,
          addrs,
          accounts.get("bob-collateral")!,
          accounts.get("bob-yes")!,
          accounts.get("bob-no")!
        ),
      ],
      [],
      "bob claim"
    );
    console.log("   bob claim unexpectedly succeeded");
  } catch (e) {
    console.log(
      "   bob claim rejected as expected: he holds no winning shares (program error 6011 NothingToClaim)"
    );
  }

  console.log(
    `\nWhile a market is open you can also run the quoting bot against it:\n  MARKET=${addrs.market.toBase58()} PROGRAM_ID=${programId.toBase58()} npm run mm`
  );
  console.log("\nDemo complete: market created, traded both ways, resolved, winner paid.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
