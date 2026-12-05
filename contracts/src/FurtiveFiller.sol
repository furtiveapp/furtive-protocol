// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FurtiveVault} from "./FurtiveVault.sol";
import {PoolKey} from "./adapters/UniswapV4Adapter.sol";

interface IPoolManagerState {
    function extsload(bytes32 slot) external view returns (bytes32);
    function exttload(bytes32 slot) external view returns (bytes32);
}

interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

/**
 * @title FurtiveFiller
 * @notice The guarded filler for private orders. An order names this contract as
 *         its only filler; anyone may then ask it to fill, and it fills only when
 *         the chain itself shows the order is due.
 *
 * Why. The vault checks an order's trigger against the pool price at the moment
 * of the fill. That price can be pushed inside one transaction, so a stop-loss
 * could be forced by whoever may fill it (finding M-01, HEY Research Lab). Naming
 * one watcher key as filler keeps outsiders out, but that key could still fill a
 * stop whenever it liked. This contract replaces trust in a key with rules on chain:
 *
 *  1. Held, not touched. Prices are recorded on chain by `poke`, at most once
 *     every SPACING per pool. A trigger order fills only when the last
 *     CONFIRMATIONS readings all show the trigger met, the newest of them is
 *     recent, and the price is past the trigger right now. Pushing a price for one
 *     transaction, or one block, is no longer enough: it has to be held across
 *     readings at least SPACING apart, against everyone free to trade it back.
 *  2. Not mid-swap. It refuses to fill while the Uniswap v4 PoolManager is
 *     unlocked, so a fill can never sit inside someone's flash-accounting callback.
 *  3. No push at the moment of the fill. Once a trigger has truly held, the price at
 *     the fill must still be within MAX_MOVE_BPS (in sqrtPrice, about twice that in
 *     price) of the last reading taken before this moment. Pushing the price further
 *     inside the fill transaction, to sell the order deeper toward its least return,
 *     is refused. In a real crash the order waits for the next reading.
 *  4. Sized to the pool. A trigger order may fill only if it is small against the
 *     liquidity of its trigger pool (an estimated price impact of at most
 *     MAX_IMPACT_BPS), so a thin pool cannot be used to sell a large stop cheaply.
 *     The trigger pool must be the first pool on the order's route.
 *
 * Nobody controls it: no owner, no settings, nothing to upgrade. It holds nothing
 * between calls: the filler fee the vault pays it goes on, in the same call, to
 * whoever asked for the fill, so anyone may run an order watcher. Everything the
 * vault already checks (the terms, route, expiry, least return) it still checks.
 */
contract FurtiveFiller {
    uint256 public constant SPACING = 30; // seconds between recorded readings of one pool
    uint256 public constant CONFIRMATIONS = 3; // readings in a row that must show the trigger met
    uint256 public constant MAX_AGE = 5 minutes; // the newest of them can be no older than this
    uint256 public constant MAX_IMPACT_BPS = 500; // largest estimated price impact on the trigger pool
    uint256 public constant MAX_MOVE_BPS = 200; // how far sqrtPrice may sit from the last earlier reading at a fill
    uint256 internal constant SLOTS = 8;
    uint256 internal constant POOLS_SLOT = 6; // Uniswap v4 PoolManager: mapping(PoolId => Pool.State)
    uint256 internal constant Q96 = 2 ** 96;
    /// @dev Uniswap v4 Lock: transient slot keccak256("Unlocked") - 1, set while the PoolManager is unlocked.
    bytes32 internal constant IS_UNLOCKED_SLOT = 0xc090fc4683624cfc3884e9d8de5eca132f2d0ec062aff75d43c0465d5ceeab23;
    address internal constant NATIVE = address(0);

    struct Reading {
        uint32 time;
        uint160 sqrtPrice;
    }

    FurtiveVault public immutable vault;
    IPoolManagerState public immutable poolManager;

    mapping(bytes32 => Reading[SLOTS]) internal _readings;
    mapping(bytes32 => uint256) public readingCount;
    uint256 private _lock = 1;

    event Poked(bytes32 indexed poolId, uint160 sqrtPrice);
    event Filled(uint256 indexed id, address indexed by);

    error Reentrancy();
    error PoolManagerUnlocked();
    error NotThisFiller();
    error NotHeld();
    error PriceMoved();
    error TooLargeForPool();
    error BadRoute();
    error NoPool();
    error TransferFailed();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(FurtiveVault vault_) {
        vault = vault_;
        poolManager = IPoolManagerState(address(vault_.poolManager()));
    }

    receive() external payable {}

    // ──────────────────────────────────────────────────────────── readings

    /// @notice Record a pool's price now, if its last reading is at least SPACING old.
    ///         Anyone may call; it can only ever record the true price of the moment.
    function poke(bytes32 poolId) public returns (bool recorded) {
        if (_unlocked()) revert PoolManagerUnlocked();
        uint160 price = _price(poolId);
        if (price == 0) revert NoPool();
        uint256 n = readingCount[poolId];
        if (n != 0 && block.timestamp < _readings[poolId][(n - 1) % SLOTS].time + SPACING) return false;
        _readings[poolId][n % SLOTS] = Reading(uint32(block.timestamp), price);
        readingCount[poolId] = n + 1;
        emit Poked(poolId, price);
        return true;
    }

    /// @notice Record several pools at once: what an order watcher calls on each pass.
    function pokeMany(bytes32[] calldata poolIds) external {
        for (uint256 i; i < poolIds.length; i++) poke(poolIds[i]);
    }

    /// @notice The i-th most recent reading of a pool (0 is the newest).
    function reading(bytes32 poolId, uint256 i) external view returns (uint32 time, uint160 sqrtPrice) {
        uint256 n = readingCount[poolId];
        if (i >= n || i >= SLOTS) return (0, 0);
        Reading memory r = _readings[poolId][(n - 1 - i) % SLOTS];
        return (r.time, r.sqrtPrice);
    }

    /// @notice Whether an order's trigger has held long enough on chain to fill it now.
    function triggerHeld(FurtiveVault.OrderTerms calldata terms) public view returns (bool) {
        if (terms.trigger == 0) return true;
        if (!vault.triggerMet(terms)) return false;
        uint256 n = readingCount[terms.poolId];
        if (n < CONFIRMATIONS) return false;
        Reading[SLOTS] storage rs = _readings[terms.poolId];
        if (block.timestamp > rs[(n - 1) % SLOTS].time + MAX_AGE) return false;
        for (uint256 i; i < CONFIRMATIONS; i++) {
            if (!_met(terms.trigger, rs[(n - 1 - i) % SLOTS].sqrtPrice, terms.triggerSqrtPrice)) return false;
        }
        return true;
    }

    // ──────────────────────────────────────────────────────────────── fill

    /**
     * @notice Fill an order that names this contract as its filler. Anyone may call,
     *         and the caller receives the order's filler fee.
     * @param route the order's route, abi.encode(PoolKey[]): passed to the vault as is
     */
    function fill(uint256 id, FurtiveVault.OrderTerms calldata terms, bytes calldata route, bytes calldata encryptedNote)
        external
        nonReentrant
    {
        if (terms.filler != address(this)) revert NotThisFiller();
        if (_unlocked()) revert PoolManagerUnlocked();
        (address asset, uint256 amount,) = vault.orders(id);

        if (terms.trigger != 0) {
            if (!steady(terms.poolId)) revert PriceMoved();
            poke(terms.poolId); // the reading of this moment counts, if it is due
            if (!triggerHeld(terms)) revert NotHeld();
            PoolKey[] memory hops = abi.decode(route, (PoolKey[]));
            if (hops.length == 0 || keccak256(abi.encode(hops[0])) != terms.poolId) revert BadRoute();
            if (asset != hops[0].currency0 && asset != hops[0].currency1) revert BadRoute();
            if (amount > maxFill(terms.poolId, asset == hops[0].currency0)) revert TooLargeForPool();
        }

        uint256 before = _balance(asset);
        vault.fillOrder(id, terms, terms.adapter, route, encryptedNote);
        uint256 fee = _balance(asset) - before;
        if (fee != 0) _send(asset, msg.sender, fee);
        emit Filled(id, msg.sender);
    }

    /// @notice Whether a pool's price now is within MAX_MOVE_BPS of its last reading
    ///         from before this moment. Readings taken at this same timestamp do not
    ///         count, so a price pushed in this block cannot vouch for itself.
    function steady(bytes32 poolId) public view returns (bool) {
        uint256 n = readingCount[poolId];
        uint256 k = n < SLOTS ? n : SLOTS;
        for (uint256 i; i < k; i++) {
            Reading memory r = _readings[poolId][(n - 1 - i) % SLOTS];
            if (r.time >= block.timestamp) continue;
            uint256 spot = _price(poolId);
            uint256 diff = spot > r.sqrtPrice ? spot - r.sqrtPrice : r.sqrtPrice - spot;
            return diff * 10_000 <= uint256(r.sqrtPrice) * MAX_MOVE_BPS;
        }
        return false;
    }

    /// @notice The largest order the trigger pool can take within MAX_IMPACT_BPS,
    ///         estimated from its in-range liquidity and price.
    /// @param zeroForOne true when the order sells the pool's currency0
    function maxFill(bytes32 poolId, bool zeroForOne) public view returns (uint256) {
        uint160 sqrtP = _price(poolId);
        uint256 liquidity = uint128(uint256(poolManager.extsload(bytes32(uint256(_stateSlot(poolId)) + 3))));
        if (sqrtP == 0 || liquidity == 0) return 0;
        // Selling x of currency0 moves 1/sqrtP by x/L: impact ~ 2*x*sqrtP/L.
        // Selling y of currency1 moves sqrtP by y/L: impact ~ 2*y/(L*sqrtP).
        if (zeroForOne) return (liquidity * Q96 * MAX_IMPACT_BPS) / (20_000 * uint256(sqrtP));
        return ((liquidity * MAX_IMPACT_BPS) / 20_000) * (uint256(sqrtP) >> 32) / 2 ** 64;
    }

    // ─────────────────────────────────────────────────────────── internals

    function _met(uint8 trigger, uint160 price, uint160 at) internal pure returns (bool) {
        if (price == 0) return false;
        if (trigger == 1) return price <= at;
        if (trigger == 2) return price >= at;
        return false;
    }

    function _stateSlot(bytes32 poolId) internal pure returns (bytes32) {
        return keccak256(abi.encode(poolId, POOLS_SLOT));
    }

    function _price(bytes32 poolId) internal view returns (uint160) {
        return uint160(uint256(poolManager.extsload(_stateSlot(poolId))));
    }

    function _unlocked() internal view returns (bool) {
        return poolManager.exttload(IS_UNLOCKED_SLOT) != bytes32(0);
    }

    function _balance(address asset) internal view returns (uint256) {
        return asset == NATIVE ? address(this).balance : IERC20Bal(asset).balanceOf(address(this));
    }

    function _send(address asset, address to, uint256 amount) internal {
        if (asset == NATIVE) {
            (bool sent,) = to.call{value: amount}("");
            if (!sent) revert TransferFailed();
            return;
        }
        (bool ok, bytes memory ret) = asset.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
