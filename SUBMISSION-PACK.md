# Foresight — submission pack

Prepared for the Solana Perps & Prediction Markets Hackathon
(main track, Solana Foundation). Deadline: Tuesday 8 December, 4:00pm ET
(2026-12-09 05:00 CST). Registration and the Submit Project form are handled
separately — this pack holds the copy and links to paste in.

> Note for whoever submits: the official form's full field list is only
> visible after logging in, so check the live form against this pack and
> fill any extra fields from the README. At least one link (GitHub, live
> demo, or video) is required by the rules.

## Project name

Foresight

## Tagline (EN)

A prediction market that lives entirely on Solana — complete-set shares,
an on-chain AMM as counterparty, and payouts nobody has to trust an
operator for.

## Tagline（中文对照）

一个完全跑在 Solana 链上的预测市场：完整组合份额计价、链上 AMM 做对手方、
结算兑付不需要信任任何运营方。

## Long description (EN)

Foresight is a binary prediction market built as a single native Rust
program on Solana. Anyone can open a yes/no market on a future event, and
the market is liquid from the first trade because the pricing rule itself
is the counterparty — there is no order book to bootstrap and no operator
holding the pot.

Every market runs on complete sets. One unit of collateral (any SPL token)
backs exactly one YES share and one NO share. Traders mint sets by
depositing collateral, redeem sets to get collateral back, and trade
against a constant-product pool that holds YES/NO inventory and charges a
1% fee that stays in the pool. The implied probability of YES is just the
pool ratio, `reserve_no / (reserve_yes + reserve_no)`, and because minting
and redeeming sets is always open, arbitrage keeps that price honest.

After the deadline the market resolves, and winning shares burn 1:1 for
collateral straight from the program-owned vault. Losing claims are
rejected on-chain. The vault is fully collateralised at every moment —
there is no state in which a winning share cannot be paid.

The repository contains the complete system: the on-chain program with
quote-math unit tests (5/5 passing), a TypeScript client, an end-to-end
lifecycle demo that executes the real compiled program in-process via
LiteSVM (create → seed → trade both directions → resolve → winner paid
exactly 365.275459 for 365.275459 winning shares → loser's claim rejected
with error 6011; full captured output in `evidence/RUN-EVIDENCE.txt`), a
devnet demo script, and a simple alternating-swap market-maker bot for
keeping a live market quoted. Everything in the repository was built
during the hackathon.

Why Solana: prediction markets need many small, cheap, final transactions
and an audience that already holds SPL tokens. Sub-second finality and
near-zero fees are what make a 1%-fee AMM market viable for small
positions, and PDA-owned vaults make the "fully collateralised" claim
something anyone can verify from the account data rather than a promise.

## Long description（中文对照）

Foresight 是一个用原生 Rust 程序写在 Solana 上的二元预测市场。任何人都可以
就未来事件开一个「是/否」市场，而且市场从第一笔交易起就有流动性——因为定价
规则本身就是对手方：没有需要冷启动的订单簿，也没有保管资金池的运营方。

每个市场都基于「完整组合」运转：1 单位抵押品（任意 SPL 代币）永远对应
1 份 YES 份额加 1 份 NO 份额。交易者存抵押品铸造组合、返还组合赎回抵押品，
并与一个持有 YES/NO 库存的恒定乘积池子交易，池子收取 1% 手续费并留在池内。
YES 的隐含概率就是池子比例 `reserve_no / (reserve_yes + reserve_no)`；由于
铸造和赎回随时开放，套利会让这个价格保持诚实。

截止时间过后市场结算，获胜份额直接从程序托管的金库里 1:1 烧毁兑付抵押品，
落败一方的领取会被链上直接拒绝。金库在任何时刻都足额抵押——不存在「赢了却
付不出」的状态。

仓库包含完整系统：链上程序及其报价数学单元测试（5/5 通过）、TypeScript
客户端、一个用 LiteSVM 在进程内真实执行已编译程序的端到端生命周期演示
（创建 → 注资 → 双向交易 → 结算 → 赢家按 365.275459 份获胜份额精确兑付
365.275459 → 输家领取被错误码 6011 拒绝；完整输出在
`evidence/RUN-EVIDENCE.txt`）、devnet 演示脚本，以及一个在活市场上交替双向
报价的简单做市机器人。仓库中的全部内容都是在本届黑客松期间建造的。

为什么是 Solana：预测市场需要大量小额、便宜、快速终局的交易，以及本来就
持有 SPL 代币的用户群。亚秒级终局性和近乎为零的手续费，才让 1% 费率的
AMM 市场对小额仓位也成立；而 PDA 托管金库让「足额抵押」成为任何人都能从
账户数据里验证的事实，而不是一句承诺。

## Links

| What | Link / status |
| --- | --- |
| GitHub repository | To be created by pushing this directory (repo name suggestion: `foresight`) — paste URL here before submitting |
| Program ID (devnet keypair) | `8WtofrmiZWV1bpQV91rZpJpAvpbmKR1qb5MwDDUYzTPZ` |
| Devnet explorer (program) | https://explorer.solana.com/address/8WtofrmiZWV1bpQV91rZpJpAvpbmKR1qb5MwDDUYzTPZ?cluster=devnet — **only valid after the deploy step below** |
| Demo video | To be recorded from DEMO-SCRIPT.md (≤3 min) — paste URL here |
| Run evidence | `evidence/RUN-EVIDENCE.txt` in the repo |

## Remaining steps before the Submit button

1. Fund the deploy keypair (`keys/authority.json`,
   `HQFGsWXC42p9CpVfyeYKiwqyQkvGoFe9f9Ra7ZrZTVDW`) with ~2 devnet SOL via
   https://faucet.solana.com (the public RPC faucet is closed; the web
   faucet needs a browser, GitHub sign-in raises the limit).
2. Deploy: `solana program deploy program/target/deploy/foresight_market.so
   --program-id program/target/deploy/foresight_market-keypair.json
   --keypair keys/authority.json --url https://api.devnet.solana.com`
3. Run the live demo: `cd client && RPC_URL=https://api.devnet.solana.com
   npm run demo` and save the transaction signatures into this pack.
4. Push the repo to GitHub, record the demo video, paste both URLs above.
5. Second, independent pre-submission check (per team discipline) — then
   submit on hackathons.solana.com before 2026-12-09 05:00 CST.
