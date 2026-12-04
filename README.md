# Furtive protocol

Private, non-custodial trading on Robinhood Chain. This repository holds everything that touches your money: the zero-knowledge circuit, the vault contracts, the SDK and the app that makes proofs on your phone.

**Live on testnet:** [furtive.app](https://furtive.app) · app [app.furtive.app](https://app.furtive.app) · bot [@BeFurtiveBot](https://t.me/BeFurtiveBot)

## How it works

Everyone's money sits in one shared vault as private notes. To trade or withdraw, your phone makes a Groth16 proof that you own notes in the vault, without revealing which ones. The vault checks the proof and acts. Nobody on the chain can tell which trade was yours.

- **No owner.** The vault has no admin, no upgrade path and no pause. Anyone may submit a transaction; only a valid proof decides what happens.
- **Your keys stay on your phone.** They come from your 12 words and never leave the device.
- **Always withdrawable.** [Furtive Rescue](https://github.com/furtiveapp/furtive-rescue) takes everything out with only your 12 words, without Furtive's servers.

## What is here

| Folder | Contents |
|---|---|
| `circuits/` | `transact.circom`: two notes in, two notes out, one public amount (about 19k constraints). The ceremony's final proving key and verification key. |
| `contracts/` | `FurtiveVault.sol`, the Uniswap v4 swap adapter, the quoter, the generated verifier, tests (including real proofs) and deploy scripts. |
| `sdk/` | Keys from 12 words, notes, the tree, proofs and chain reading. Shared by the app and the rescue tool. |
| `app/` | The Telegram mini-app, including `app/rescue`, the source of Furtive Rescue. |

## Testnet (Robinhood Chain, 46630)

| Contract | Address |
|---|---|
| FurtiveVault | `0xC091878aB83f32c1827Aa4c44F51b162e997E0b0` |
| Verifier | `0xe7D0cBDf5E9d0c4645BAD90EDe4f4535d6157aC3` |
| Uniswap v4 adapter | `0xC9083d143b2C91bde06A2a854dB481Abe8C4324D` |
| Quoter | `0x520B8fC1a687eeD97Ad4015c4242A2111d8332aE` |

The verifier carries the key from the [Furtive ceremony](https://github.com/furtiveapp/furtive-ceremony): 9 contributions, sealed with drand round 6693446, final key sha256 `5ac3145e815c84f5b581a39d93b993ca2f3f62517306c955dac32ab417c8d5e0`. Earlier vaults are retired and listed, with their rescue pages, at [furtive.app/changelog](https://furtive.app/changelog).

## $FURTIVE token (Robinhood Chain mainnet)

| | |
|---|---|
| Contract | [`0x61529dF7672D8aCaBb50cBb260978be4dD7C5c59`](https://robinhoodchain.blockscout.com/address/0x61529dF7672D8aCaBb50cBb260978be4dD7C5c59?tab=contract) |
| Source | Verified on the explorer as `PonsV2LauncherToken` |
| Supply | 1,000,000,000, created once at launch |
| Launch | Pons, paired with ETH, liquidity locked in a Uniswap v4 pool |

The token was deployed by Pons's launch factory, so its code is Pons's and is not part of this repository. Its source is public and verified on the explorer. It is a standard OpenZeppelin ERC-20 with `burn` and `burnFrom`, plus read-only token details (name, logo, socials). It has no owner or admin functions, no mint after launch, no pause, no blacklist and no transfer tax. You can check the match against Pons's own verified [PonsV2LaunchDeployer](https://robinhoodchain.blockscout.com/address/0x28d15A7238B814f5b04E7a5F87aC498ba511f199?tab=contract), which contains the same `PonsV2LauncherToken` source.

The token never touches the vault. Each week, 30% of Furtive's fees buy $FURTIVE and send it to `0x000000000000000000000000000000000000dEaD`; every burn is listed with its transaction at [furtive.app/token](https://furtive.app/token). The only official address is the one published there.

## Build

```
cd contracts && forge install foundry-rs/forge-std && forge test
cd app && npm install && npx vite build
```

The tests prove with the ceremony key in `circuits/build/transact_final.zkey`. `circuits/scripts/build.mjs` makes single-contributor development keys for local experiments only; it writes them to `circuits/build/dev/` and never touches the verifier in `contracts/`.

## Licence and credits

GPL-3.0. Built on circom, snarkjs, Privacy Pools, LeanIMT and more: see [CREDITS.md](CREDITS.md).

Security issues: security@furtive.app, or a private report through this repository's Security tab.
