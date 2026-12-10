// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {FurtiveVault} from "../src/FurtiveVault.sol";
import {FurtiveFiller} from "../src/FurtiveFiller.sol";
import {FurtiveQuoter} from "../src/FurtiveQuoter.sol";
import {Groth16Verifier} from "../src/verifiers/TransactVerifier.sol";
import {UniswapV4Adapter} from "../src/adapters/UniswapV4Adapter.sol";

/// Robinhood Chain mainnet (4663), the beta. Deploy through tools/mainnet-deploy.mjs,
/// which refuses any verifier that is not the ceremony's and rehearses on a fork first.
///
/// Beta deposit limits are small on purpose and fixed in the vault's code: they double
/// every 14 days from launch and are gone after 8 doublings. Nobody can change them.
///   ETH   0.05 per deposit, 1 in total
///   USDG  100 per deposit, 2,000 in total
contract DeployMainnet is Script {
    address constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    /// The public fee wallet. Fees collected here fund the weekly buyback and burn.
    address constant TREASURY = 0xeaf77A091047524B58f8E3Ae1dD265D87a8B42E6;

    function run() external {
        require(block.chainid == 4663, "mainnet only");
        uint256 pk = vm.envUint("DEPLOYER_PK");

        vm.startBroadcast(pk);
        Groth16Verifier verifier = new Groth16Verifier();
        FurtiveVault vault = new FurtiveVault(
            address(verifier),
            POOL_MANAGER,
            TREASURY,
            30, // 0.30% swap fee
            FurtiveVault.BaseAsset(address(0), 0.05 ether, 1 ether),
            FurtiveVault.BaseAsset(USDG, 100e6, 2_000e6)
        );
        UniswapV4Adapter adapter = new UniswapV4Adapter(POOL_MANAGER);
        FurtiveQuoter quoter = new FurtiveQuoter(POOL_MANAGER);
        FurtiveFiller filler = new FurtiveFiller(vault);
        vm.stopBroadcast();

        console.log("verifier", address(verifier));
        console.log("vault   ", address(vault));
        console.log("adapter ", address(adapter));
        console.log("quoter  ", address(quoter));
        console.log("filler  ", address(filler));
    }
}
