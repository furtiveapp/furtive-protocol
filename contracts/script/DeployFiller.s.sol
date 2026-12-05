// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {FurtiveVault} from "../src/FurtiveVault.sol";
import {FurtiveFiller} from "../src/FurtiveFiller.sol";

/// The guarded filler for the testnet vault. It has no owner and no settings.
///   FOUNDRY_PROFILE=deploy forge script script/DeployFiller.s.sol --rpc-url rh_testnet --broadcast
contract DeployFiller is Script {
    address constant VAULT = 0xC091878aB83f32c1827Aa4c44F51b162e997E0b0;

    function run() external {
        require(block.chainid == 46630, "testnet only");
        uint256 pk = vm.envUint("DEPLOYER_PK");
        vm.startBroadcast(pk);
        FurtiveFiller filler = new FurtiveFiller(FurtiveVault(payable(VAULT)));
        vm.stopBroadcast();
        console.log("filler", address(filler));
        console.log("poolManager", address(filler.poolManager()));
    }
}
