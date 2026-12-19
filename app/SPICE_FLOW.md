# Funding a Furtive buy with ETH

On Robinhood Chain mainnet (4663), an unlocked beta account can choose **Add funds → From another chain**. A Telegram Buy ticket opens the same screen through **Add ETH to buy** for a zero ETH balance or **Add more ETH** for a shortfall. After funding, the ticket keeps the edited amount and waits for a fresh Buy tap. Funding alone never submits that trade.

## Setup

Use the PR branch with the existing sibling `sdk/src` directory. The review used Node 22 and npm 10. From the repository root, run the following checks.

```sh
cd app
npm ci --ignore-scripts
npm run test:flow
npm run build
```

Keep Furtive’s existing relayer settings, mainnet RPC and proof assets. Set `VITE_MAINNET_OPEN=1` for mainnet. Leaving both Flow settings unset keeps the original funding choice and assets-only build.

- For an unsigned preview, set `VITE_FLOW_PREVIEW=1`. This uses example balances and live estimates with no submission button.
- For the wallet build, leave `VITE_FLOW_PREVIEW` unset and set `VITE_FLOW_PRIVY_APP_ID=cmltzt02300i20cl8zqgzgho8`. This is Spicenet’s fixed public production app ID for both web and Telegram.
- Spicenet manages the Privy configuration. It includes `https://furtive.app` and `https://app.furtive.app`, plus a permanent entry for `https://web.telegram.org`. Telegram Web embeds the Mini App, so the wallet requires both the Mini App origin and the Telegram Web parent. A different preview host needs its own origin entry in the same app.
- Keep the ID fixed across upgrades. A returning user signs in with the same email to recover the same Flow funding wallet. Furtive’s account, recovery words, deposit address and private notes stay separate. Never put secrets in Vite variables.

Rebuild after changing settings. For local wallet review use `http://localhost:5173` with the existing Vite Cloudflare plugin. For a configured build, serve the generated Cloudflare Worker **and** its client assets together. The Wrangler deploy configuration points to both. A static-only copy cannot serve the market check.

## Production services

The public React SDK uses `https://tx-submission-api.spicenet.io`. The same-origin `GET /api/flow-markets` handler reads the Robinhood USDG mapping and escrow balances from `https://explorer.spicenet.io/_rollup/modules/settlements/`. Explorer does not allow cross-origin browser reads. The handler accepts no parameters, forwards no user headers and returns uncached data. The app checks the mapping, decimals and available liquidity before confirmation. A missing or inconsistent read blocks funding.

For Ethereum source swaps, the preview and wallet use Uniswap v3. The app excludes Metric on Ethereum because its WETH/USDC pool returned a quote that reverted during execution simulation. Other chains keep the SDK defaults. Direct USDC funding needs no source swap.

## What to verify

1. On testnet or without confirmed mainnet eligibility, the cross-chain choice stays hidden. On mainnet, compare the full deposit address under both funding choices.
2. Check email sign-in, reconnection with the same account, registration, EIP-7702 authorizations, the funding signature and any external wallet transfer. The review shows the maximum source spend, fees, swap slippage, native ETH delivery, vault gas reserve and resulting private ETH. An external wallet also needs its own gas.
3. Confirm the ETH pool’s per-deposit limit and free space after held and escrowed ETH. A quote reserves no space. The ETH delivery must cover the gas reserve. If space shrinks or gas rises beyond the reserve, the ETH stays at the deposit address until the reviewed move can complete.
4. Check the Robinhood receipt for the original escrow withdrawal, fees, USDG swap and final native ETH payment. USDG is an intermediate settlement asset. The final payment sends the quoted ETH to the Furtive deposit address. Extra swap output stays in the Flow wallet. Public funding links these wallets.
5. Verify the separate Furtive vault deposit and matching account-owned note for exactly the ETH delivered less the reviewed reserve. The vault call includes the payout hash and uses the original deposit nonce. Unused gas remains at the deposit address. Only verified vault credit counts as private ETH.
6. Exercise both Telegram entry points on the configured build. Use `?net=mainnet&open=add` and a chat Buy link with `?net=mainnet&trade=<listed-token-address>&side=buy&amount=0.0001&go=1`. With insufficient ETH, edit the amount, fund, then check the returned ticket and fresh Buy confirmation. A local WebApp fixture cannot establish live Telegram sign-in, wallet prompts or chat receipts.

## Interrupted payments

Reopen **From another chain** with the original email. Recovery uses SDK action history, original steps, relayer status and canonical receipts. An interrupted delivery can resume the vault move without resending the source funds.

When **Add funds** opens, the direct deposit watcher checks payments to the deposit address in ranges of up to 30,000 blocks. It scans back to Robinhood block 141,000,000, before Furtive introduced tagged ETH payouts. It can stop earlier if the address had both zero ETH and a zero nonce at the same block.

After a successful check, the browser remembers finalized ranges without a Flow tag for this network and deposit address. Subsequent checks verify the saved block hash and skip those ranges. Blocks after finality and any range containing a tagged payment are checked again. A missing or invalid cache, unavailable local storage or missing finality data falls back to the ordinary scan. The cache contains only block ranges and a finalized block reference. It never serves as proof of private credit.

Direct ETH can move automatically even if the app was closed when it arrived. This includes any available ETH above the gas reserve once all tagged payouts have matching private credit. If tokens arrived alongside ETH, the app waits for the ETH receipt before moving the tokens. An unresolved tagged payment keeps both automatic moves on hold. If a log query fails or the balance changes, use **Recheck deposit**. Do not send again.

If the payout stops, contact **Spicenet support** with the original action ID. Do not send again. If the deposit nonce has already been used and the note cannot be verified, check the original vault transaction before taking further action.

## Verification status

The following preview checks used the ETH build at `c0ff47a`, before the change to older direct deposits. To retest the change, send ETH directly with the app closed. Reopen **Add funds** after more than 2,048 blocks and verify automatic private credit, including when a token is also waiting. Check separately that a tagged payment without matching credit still blocks both automatic moves.

The funded preview test in Telegram Web on Chrome confirmed native ETH delivery, matching private credit and a return to the edited Buy ticket without a trade. After Spicenet made the Telegram Web origin permanent, opening the Mini App again through the test bot recovered the same Flow wallet and verified the previous deposit through **Add funds → From another chain**. No second transfer was needed.

In Telegram Desktop on macOS, the preview bot opened the same Mainnet funding form from both **Add funds** and **Buy → Add more ETH**. Email sign-in recovered the same Flow wallet, Furtive deposit address and private credit from the Telegram Web test. The Base ETH picker showed the available balance. This check stopped before signing, funding or trading.

On the later `f6a9b65` preview, one Telegram Desktop request spent 0.0000435 Base ETH. The payout delivered 0.000022909734885359 ETH. The automatic vault step stopped. After confirming that the original nonce was unused and no deposit was pending, one tap on **Move** credited the quoted 0.000001909734885359 ETH privately.

On `ace0169`, Telegram Desktop picked up a 0.00012 ETH top-up on Ethereum. The funding request stopped during source simulation. No source swap, escrow transfer, Robinhood payout or new cross-chain credit occurred. A separate automatic deposit of existing ETH succeeded. The updated route passed read-only simulation of all five Ethereum calls at the failure block and at the chain tip.

For the retest, wait for the original action to reconcile. Reuse the existing Flow balance and review a fresh quote, including fees and credit after the gas reserve. Verify that one funding request produces one matching private note without a manual move.

The updated automatic path still needs a funded Desktop retest. Native mobile clients and the production bot remain unverified. Furtive owns the signing regression, merge and deployment.
