# Cross-chain deposits in Add funds

Review base is `furtiveapp/furtive-protocol` main at `20d5dfbab58ef59df2b3ce5b7f4cf1f692901b4d`. Check the diff against the revision intended for deployment. The live app's deposit screen and vault matched this base when checked, but the exact deployed commit was unavailable.

## Local review

Apply the patch from the repository root with a clean working tree. Keep the existing sibling `sdk/src` directory. The following checks used Node 22 and npm 10.

```sh
git apply --check Furtive-Spice-Flow.patch
git apply Furtive-Spice-Flow.patch
cd app
npm ci --ignore-scripts
npm run test:flow
npm run build
```

The app defaults to testnet. Leave both Flow settings unset to keep the original Add funds screen. To review the new choice, retain Furtive's existing `VITE_RELAYER_URL` for beta eligibility, `VITE_RELAYER_MAINNET_URL` for mainnet and optional `VITE_MAINNET_RPC`. Use `VITE_MAINNET_OPEN=1` and an unlocked beta account on Robinhood Chain mainnet (4663).

- For unsigned review, set `VITE_FLOW_PREVIEW=1`. This overrides the wallet setting, supplies example source positions and requests live estimates. The preview has no submission button.
- Spicenet manages Privy for the separate Flow funding wallet. Furtive keeps its existing 12-word account, deposit address and private notes. Furtive only needs to supply a mainnet beta invite for Spicenet's live test.
- For the Spicenet test build, leave `VITE_FLOW_PREVIEW` unset and set `VITE_FLOW_PRIVY_APP_ID` to the public Spicenet test app ID `cmltzt02300i20cl8zqgzgho8`. Use the registered origin `http://localhost:5173` and a dedicated test email. Keep these settings in the test environment. Never include secrets in Vite variables.
- Before production, Spicenet will confirm the production app ID and register the agreed origin. Furtive enables the feature by setting the public app ID in its build after review. Check email recovery, EIP-7702 authorizations and external wallets on that origin, including mobile and Telegram. Keep the same production app ID for returning users. A different app ID can give the same email a different funding wallet.
- Rebuild after changing these settings. Check that the target origin can reach the configured Privy services, the public RPCs in `src/flow/rpc.ts`, the Spicenet submission API and the settlement reads in `src/flow/markets.ts`. A missing fee estimate, liquidity check, eligibility response or capacity read blocks funding.

## What to check before enabling

1. On testnet and without confirmed beta access, only the existing route should appear. On eligible mainnet accounts, compare the full recipient on both tabs. Flow sends canonical USDG to that account's deposit address. Furtive alone handles the subsequent vault deposit, private notes, recovery words and trades.
2. Create a separate funding wallet by email, then reconnect with the same email. Check registration, chain authorizations, the funding signature and any external transfer against the review. The public React SDK uses `useSpiceSupply` with an input-inclusive budget. Eligible positions and fees vary by route. Try Base USDC and a liquid non-USDC route such as Base ETH.
3. On mobile and desktop, verify the public funding, vault space and escrow notices before confirmation. Check **Net after fees** at full USDG precision. With simulated quotes, 24.988566 and 24.999999 must each remain distinct from 25. No new deposit minimum applies.
4. Recheck the per-deposit limit and total capacity less held and escrowed USDG. A quote reserves no space. If the pool fills in transit, move only the available amount. The remainder stays at the deposit address. Retry the remaining vault move when space returns.
5. Interrupt a test after submission and reopen with the original login. Reconcile through the SDK's submission lookup, action history, recovery status and onchain receipts. A stopped payout with confirmed funding requires resolution against the original action ID. Never resubmit funds to fix a missing payout.
6. Verify the escrow withdrawal, fee transfers and final USDG transfer in the Robinhood receipt. Separately verify each later Furtive vault deposit and the matching note for this account. Delivery alone cannot prove private credit.

## Recovery checks

- An external wallet needs native gas in addition to its transfer. Check zero gas, refusal of the wallet prompt and a balance drop between review and confirmation. A payment request that was already accepted remains with the original backend action.
- The app checks the SDK's recent wallet actions and its separate pending-action check. Test an older stopped payout alongside a newer successful payment. A pending or stopped payment should keep its own action ID visible. Historical support investigations beyond the recent list require the original backend record.
- Simulate the gas sponsor refusing a vault move, then retry when available. Each approval should cover only the amount being moved. Check both the transfer and the account's decrypted deposit note. For overlapping arrivals, the app allocates verified vault deposits to the oldest funds first. It reconstructs the earlier balance from a block-pinned balance and indexed USDG transfers.

Local tests use synthetic actions, RPC responses and notes. Before release, complete an authorized beta acceptance with the actual wallet configuration and verify both receipts. Furtive controls review, merge and deployment.
