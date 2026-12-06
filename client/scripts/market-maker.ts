/**
 * A tiny automated trader that leans against its own last trade, to show
 * the pool quoting continuously and the implied price discovering a level.
 * In a real deployment this role is played by arbitrageurs and LPs; the
 * point here is that the market never needs a human to post a quote.
 *
 *   MARKET=<market pubkey> COLLATERAL_MINT=<mint> npm run mm
 *
 * Env: RPC_URL, PROGRAM_ID, KEYS_DIR (uses mm.json), TRADES (default 8)
 */
import { Connection, PublicKey } from "@solana/web3.js";
import {
  getOrCreateAssociatedTokenAccount,
  getAccount,
} from "@solana/spl-token";
import * as path from "path";
import {
  impliedYesPrice,
  loadKeypair,
  mintSetIx,
  parseMarket,
  redeemSetIx,
  send,
  swapIx,
  SIDE_SELL_NO,
  SIDE_SELL_YES,
} from "../src/market";
import { deriveMarket } from "../src/market";

const UNIT = 1_000_000n;

async function bal(conn: Connection, a: PublicKey): Promise<bigint> {
  try {
    return (await getAccount(conn, a)).amount;
  } catch {
    return 0n;
  }
}

async function main() {
  const rpc = process.env.RPC_URL ?? "http://127.0.0.1:8899";
  const programId = new PublicKey(process.env.PROGRAM_ID ?? "");
  const keysDir = process.env.KEYS_DIR ?? path.join(__dirname, "../../keys");
  const marketKey = new PublicKey(process.env.MARKET ?? "");
  const trades = Number(process.env.TRADES ?? "8");

  const conn = new Connection(rpc, "confirmed");
  const mm = loadKeypair(path.join(keysDir, "mm.json"));
  const payer = loadKeypair(path.join(keysDir, "authority.json"));

  const info = await conn.getAccountInfo(marketKey);
  if (!info) throw new Error("market account not found");
  const state = parseMarket(info.data as Buffer);
  const addrs = deriveMarket(programId, state.authority, state.marketId);
  console.log(`market "${state.question}" by ${state.authority.toBase58()}`);

  const collateral = await getOrCreateAssociatedTokenAccount(
    conn,
    payer,
    new PublicKey(
      // collateral mint is not stored in the parsed view; read pool vault's mint via token account
      (await getAccount(conn, addrs.vault)).mint
    ),
    mm.publicKey
  );
  const yes = await getOrCreateAssociatedTokenAccount(
    conn,
    payer,
    addrs.yesMint,
    mm.publicKey
  );
  const no = await getOrCreateAssociatedTokenAccount(
    conn,
    payer,
    addrs.noMint,
    mm.publicKey
  );

  // Start flat: mint 400 sets so the bot holds both legs.
  await send(
    conn,
    mm,
    [
      mintSetIx(
        programId,
        mm.publicKey,
        addrs,
        collateral.address,
        yes.address,
        no.address,
        400n * UNIT
      ),
    ],
    [],
    "mm mint_set 400"
  );

  let side = SIDE_SELL_NO;
  for (let i = 0; i < trades; i++) {
    const ry = await bal(conn, addrs.poolYes);
    const rn = await bal(conn, addrs.poolNo);
    const size = BigInt(20 + ((i * 37) % 60)) * UNIT; // 20..79, deterministic
    await send(
      conn,
      mm,
      [
        swapIx(
          programId,
          mm.publicKey,
          addrs,
          yes.address,
          no.address,
          side,
          size,
          0n
        ),
      ],
      [],
      `mm swap ${side === SIDE_SELL_NO ? "NO->YES" : "YES->NO"} ${size / UNIT}`
    );
    const ry2 = await bal(conn, addrs.poolYes);
    const rn2 = await bal(conn, addrs.poolNo);
    console.log(
      `  trade ${i + 1}: price ${impliedYesPrice(ry, rn).toFixed(3)} -> ${impliedYesPrice(ry2, rn2).toFixed(3)}`
    );
    side = side === SIDE_SELL_NO ? SIDE_SELL_YES : SIDE_SELL_NO;
  }

  // End flat: merge whatever pairs remain back into collateral.
  const y = await bal(conn, yes.address);
  const n = await bal(conn, no.address);
  const pairs = y < n ? y : n;
  if (pairs > 0n) {
    await send(
      conn,
      mm,
      [
        redeemSetIx(
          programId,
          mm.publicKey,
          addrs,
          collateral.address,
          yes.address,
          no.address,
          pairs
        ),
      ],
      [],
      `mm redeem_set ${pairs / UNIT}`
    );
  }
  console.log("market-maker run complete");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
