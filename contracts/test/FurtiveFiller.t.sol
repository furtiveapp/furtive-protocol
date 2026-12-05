// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// The guarded filler against HEY Research Lab's M-01 attacks, on a fork of Robinhood
// Chain testnet with the live Uniswap v4 PoolManager and real Groth16 proofs.
//   forge test --match-contract FurtiveFillerTest --match-test "test_filler" -vv

import {console} from "forge-std/Test.sol";
import {FurtiveVaultTest} from "./FurtiveVault.t.sol";
import {FurtiveQuoter} from "../src/FurtiveQuoter.sol";
import {Groth16Verifier} from "../src/verifiers/TransactVerifier.sol";
import {FurtiveVault} from "../src/FurtiveVault.sol";
import {FurtiveFiller} from "../src/FurtiveFiller.sol";
import {UniswapV4Adapter, PoolKey, SwapParams, IPoolManager} from "../src/adapters/UniswapV4Adapter.sol";
import {MockERC20} from "./mocks/Mocks.sol";
import {LiquidityHelper, IPoolManagerAdmin} from "./fork/UniswapV4Fork.t.sol";

/// @dev Moves a pool's price and leaves it there: a real market move, or someone holding one.
contract Mover {
    uint160 internal constant MIN_SQRT_PRICE = 4295128739;
    uint160 internal constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342;
    IPoolManager immutable pm;
    PoolKey key;

    constructor(address pm_, PoolKey memory key_) {
        pm = IPoolManager(pm_);
        key = key_;
    }

    /// sell `amount` tokens (the token's price falls)
    function sell(uint256 amount) external {
        pm.unlock(abi.encode(uint8(1), amount));
    }

    /// buy tokens back with `amount` ETH (the token's price rises)
    function buy(uint256 amount) external {
        pm.unlock(abi.encode(uint8(2), amount));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (uint8 step, uint256 amount) = abi.decode(data, (uint8, uint256));
        if (step == 1) {
            int256 d = pm.swap(key, SwapParams(false, -int256(amount), MAX_SQRT_PRICE - 1), "");
            pm.sync(key.currency1);
            MockERC20(key.currency1).transfer(address(pm), amount);
            pm.settle();
            pm.take(address(0), address(this), uint256(uint128(int128(d >> 128))));
        } else {
            int256 d = pm.swap(key, SwapParams(true, -int256(amount), MIN_SQRT_PRICE + 1), "");
            pm.sync(address(0));
            pm.settle{value: amount}();
            pm.take(key.currency1, address(this), uint256(uint128(int128(d))));
        }
        return "";
    }

    receive() external payable {}
}

/// @dev Calls the filler from inside an unlock callback, as a flash attack would.
contract InsideUnlock {
    IPoolManager immutable pm;
    FurtiveFiller immutable filler;

    constructor(address pm_, FurtiveFiller filler_) {
        pm = IPoolManager(pm_);
        filler = filler_;
    }

    function run(uint256 id, FurtiveVault.OrderTerms calldata terms, bytes calldata route, bytes calldata note) external {
        pm.unlock(abi.encode(id, terms, route, note));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route, bytes memory note) =
            abi.decode(data, (uint256, FurtiveVault.OrderTerms, bytes, bytes));
        filler.fill(id, terms, route, note);
        return "";
    }
}

contract FurtiveFillerTest is FurtiveVaultTest {
    address constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    uint160 constant PRICE_ONE = 79228162514264337593543950336;
    UniswapV4Adapter v4;
    FurtiveQuoter quoter;
    MockERC20 stock;
    PoolKey pool;
    address watcher = makeAddr("watcher");
    FurtiveFiller filler;
    Mover market;

    function _poolManager() internal pure override returns (address) {
        return POOL_MANAGER;
    }

    // the same fork set-up as HEY's ForcedStopLoss test: the live PoolManager, the
    // ceremony verifier, and a 0.3% ETH/STOCK pool at 1:1 with about 200 of each
    function setUp() public override {
        vm.createSelectFork("rh_testnet");
        Groth16Verifier verifier = new Groth16Verifier();
        stock = new MockERC20("STOCK", 18);
        usdg = stock;
        vault = new FurtiveVault(
            address(verifier),
            POOL_MANAGER,
            treasury,
            30,
            FurtiveVault.BaseAsset(ETH, 10 ether, 100 ether),
            FurtiveVault.BaseAsset(address(stock), 1_000 ether, 100_000 ether)
        );
        v4 = new UniswapV4Adapter(POOL_MANAGER);
        quoter = new FurtiveQuoter(POOL_MANAGER);
        pool = PoolKey(address(0), address(stock), 3000, 60, address(0));
        IPoolManagerAdmin(POOL_MANAGER).initialize(pool, PRICE_ONE);
        LiquidityHelper lp = new LiquidityHelper(POOL_MANAGER);
        vm.deal(address(lp), 1_000 ether);
        stock.mint(address(lp), 1_000 ether);
        lp.add(pool, 200 ether);
        stock.mint(alice, 10 ether);

        filler = new FurtiveFiller(vault);
        market = new Mover(POOL_MANAGER, pool);
        stock.mint(address(market), 100 ether);
        vm.deal(address(market), 100 ether);
    }

    /// alice's 10% stop-loss on 5 STOCK, as the app builds it, filled through the guarded filler
    function _stop(PoolKey memory p, uint256 fillerFee) internal returns (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) {
        Note memory n = _deposit(alice, 11, 12, address(stock), 5 ether);
        Note memory proceeds = _note(31, 32, ETH, 0);
        bytes32 pid = keccak256(abi.encode(p));
        uint160 sqrtNow = uint160(uint256(IExtsloadLite(POOL_MANAGER).extsload(keccak256(abi.encode(pid, uint256(6))))));
        PoolKey[] memory hops = new PoolKey[](1);
        hops[0] = p;
        route = abi.encode(hops);
        uint256 afterFee = 5 ether - (5 ether * 30) / 10_000 - fillerFee;
        (bool ok, uint256 marketNow) = quoter.quote(address(stock), afterFee, hops);
        assertTrue(ok);
        terms.assetOut = ETH;
        terms.minOut = ((marketNow * 900_000) / 1_000_000) * (10_000 - 800) / 10_000;
        terms.outNpk = proceeds.npk;
        terms.outNoteHash = keccak256("proceeds-note");
        terms.cancelNpk = 999;
        terms.cancelNoteHash = keccak256("cancel-note");
        terms.cancelKeyHash = keccak256(abi.encode(CANCEL_KEY));
        terms.expiry = uint64(block.timestamp + 7 days);
        terms.trigger = 2; // a lower STOCK price is a higher sqrtPrice
        terms.poolId = pid;
        terms.triggerSqrtPrice = uint160((uint256(sqrtNow) * 1e12) / 948_683_298_051); // sqrtNow / sqrt(0.9)
        terms.fillerFee = fillerFee;
        terms.filler = address(filler);
        terms.adapter = address(v4);
        terms.routeHash = keccak256(route);
        terms.salt = 7;
        id = _placeOrder(n, terms);
    }

    uint256 internal clock; // tracked here: under via-ir, block.timestamp + n is read once

    function _after(uint256 secs) internal {
        if (clock == 0) clock = block.timestamp;
        clock += secs;
        vm.warp(clock);
    }

    function _open(uint256 id) internal view returns (uint256 amount) {
        (, amount,) = vault.orders(id);
    }

    function _pokeEvery30s(uint256 times) internal {
        for (uint256 i; i < times; i++) {
            _after(30);
            filler.poke(keccak256(abi.encode(pool)));
        }
    }

    // ─────────────────────────────────────────────── the attacks are refused

    function test_filler_refuses_the_sandwich_even_with_readings_at_the_true_price() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0);
        _pokeEvery30s(3); // the watcher has been recording the true price

        // mallory sells to push the price past the trigger and asks the filler, all in one transaction
        _after(30);
        market.sell(11 ether);
        assertTrue(vault.triggerMet(terms), "spot price is past the trigger");
        // refused twice over: the price is far from the last earlier reading, and it never held
        vm.expectRevert(FurtiveFiller.PriceMoved.selector);
        filler.fill(id, terms, route, "proceeds-note");
        assertFalse(filler.triggerHeld(terms), "and the trigger never held");
        assertEq(_open(id), 5 ether, "the order is untouched");
        console.log("sandwich refused: price pushed in the fill transaction, and never held");
    }

    function test_filler_refuses_a_fill_from_inside_an_unlock() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0);
        InsideUnlock bad = new InsideUnlock(POOL_MANAGER, filler);
        vm.expectRevert(FurtiveFiller.PoolManagerUnlocked.selector);
        bad.run(id, terms, route, "proceeds-note");
        assertEq(_open(id), 5 ether);
    }

    function test_filler_refuses_a_push_that_is_not_held() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0);
        bytes32 pid = keccak256(abi.encode(pool));
        // pushed past the trigger for one reading, back for the next, pushed again
        _after(30);
        market.sell(11 ether);
        filler.poke(pid);
        market.buy(address(market).balance > 9 ether ? 9 ether : address(market).balance);
        _pokeEvery30s(1);
        _after(30);
        market.sell(11 ether);
        _pokeEvery30s(1); // the second push is even recorded, so the price looks steady at the fill
        _after(30);
        assertTrue(vault.triggerMet(terms));
        assertTrue(filler.steady(pid));
        vm.expectRevert(FurtiveFiller.NotHeld.selector); // past, back, past: not held
        filler.fill(id, terms, route, "proceeds-note");
        assertEq(_open(id), 5 ether);
    }

    function test_filler_only_fills_orders_that_name_it() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0);
        terms.filler = watcher;
        vm.expectRevert(FurtiveFiller.NotThisFiller.selector);
        filler.fill(id, terms, route, "proceeds-note");
    }

    function test_filler_refuses_a_stop_too_large_for_a_thin_pool() public {
        // a thin ETH/STOCK pool, a tenth as deep, at the same price
        PoolKey memory thin = PoolKey(address(0), address(stock), 500, 10, address(0));
        IPoolManagerAdmin(POOL_MANAGER).initialize(thin, PRICE_ONE);
        LiquidityHelper lp = new LiquidityHelper(POOL_MANAGER);
        vm.deal(address(lp), 100 ether);
        stock.mint(address(lp), 100 ether);
        lp.add(thin, 20 ether);
        bytes32 tid = keccak256(abi.encode(thin));

        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(thin, 0);
        assertLt(filler.maxFill(tid, false), 5 ether, "5 STOCK is too much for this pool");
        // the price really falls and stays down: the trigger has held
        Mover m = new Mover(POOL_MANAGER, thin);
        stock.mint(address(m), 10 ether);
        _after(30);
        m.sell(2 ether);
        for (uint256 i; i < 3; i++) {
            _after(30);
            filler.poke(tid);
        }
        assertTrue(filler.triggerHeld(terms));
        vm.expectRevert(FurtiveFiller.TooLargeForPool.selector);
        filler.fill(id, terms, route, "proceeds-note");
        assertEq(_open(id), 5 ether, "the stop waits rather than sell into a thin pool");
    }

    function test_filler_refuses_a_deeper_push_after_the_trigger_really_held() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0);
        // the market really falls 15% and stays there for three readings
        _after(30);
        market.sell(17 ether);
        _pokeEvery30s(3);
        assertTrue(filler.triggerHeld(terms), "the trigger truly held");

        // mallory now pushes the price much further in the fill transaction, to sell alice deeper
        _after(30);
        market.sell(20 ether);
        vm.expectRevert(FurtiveFiller.PriceMoved.selector);
        filler.fill(id, terms, route, "proceeds-note");
        assertEq(_open(id), 5 ether, "the order is untouched");
        console.log("deeper push at fill time refused: price far from the last earlier reading");
    }

    // ─────────────────────────────────────────────── honest fills still work

    function test_filler_fills_a_stop_once_the_price_has_held_and_pays_the_caller() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0.01 ether);
        // the market really falls 15% and stays there
        _after(30);
        market.sell(17 ether);
        assertTrue(vault.triggerMet(terms));
        assertFalse(filler.triggerHeld(terms), "not yet: no readings");
        _pokeEvery30s(2);
        assertFalse(filler.triggerHeld(terms), "two readings are not enough");

        _after(30);
        vm.prank(bob); // anyone may fill; the third reading is taken by the fill itself
        filler.fill(id, terms, route, "proceeds-note");
        assertEq(_open(id), 0, "filled");
        assertGe(vault.held(ETH), terms.minOut, "alice got at least her least return");
        assertEq(stock.balanceOf(bob), 0.01 ether, "the caller earns the filler fee");
        assertEq(stock.balanceOf(address(filler)), 0, "the filler keeps nothing");
        console.log("honest stop filled after the price held ~90s; alice's note (wei):", vault.held(ETH));
    }

    function test_filler_fills_orders_without_a_trigger_at_once() public {
        (uint256 id, FurtiveVault.OrderTerms memory terms, bytes memory route) = _stop(pool, 0);
        // a market sell set to fill at once: no trigger, so no readings needed
        // (built as a fresh order with trigger 0)
        id; terms; route;
        Note memory n = _deposit(alice, 21, 22, address(stock), 1 ether);
        FurtiveVault.OrderTerms memory t2 = terms;
        t2.trigger = 0;
        t2.minOut = 0.5 ether;
        t2.salt = 8;
        uint256 id2 = _placeOrder(n, t2);
        filler.fill(id2, t2, route, "proceeds-note");
        assertEq(_open(id2), 0);
    }

    function test_filler_poke_keeps_its_spacing() public {
        bytes32 pid = keccak256(abi.encode(pool));
        assertTrue(filler.poke(pid));
        assertFalse(filler.poke(pid), "too soon");
        _after(29);
        assertFalse(filler.poke(pid), "still too soon");
        _after(1);
        assertTrue(filler.poke(pid));
        assertEq(filler.readingCount(pid), 2);
    }
}

interface IExtsloadLite {
    function extsload(bytes32 slot) external view returns (bytes32);
}
