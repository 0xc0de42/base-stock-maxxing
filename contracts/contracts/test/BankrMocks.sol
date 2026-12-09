// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BankrTypes, IBankrNativeLedger, IBankrNativeHolderRewards, IBankrNativeVestingEscrow}
    from "../bankr/IBankrNative.sol";
import {IFusionLaunchAdapter} from "../common/IFusionLaunchAdapter.sol";

contract BankrMockToken is ERC20 {
    uint256 public transferFeeBps;
    constructor() ERC20("Bankr test asset", "BTEST") {}
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function setTransferFee(uint256 fee) external { transferFeeBps = fee; }
    function _update(address from, address to, uint256 amount) internal override {
        uint256 fee = from != address(0) && to != address(0) ? amount * transferFeeBps / 10_000 : 0;
        if (fee != 0) super._update(from, address(0), fee);
        super._update(from, to, amount - fee);
    }
}

contract BankrMockWeth is BankrMockToken {
    function deposit() external payable { _mint(msg.sender, msg.value); }
}

/// @dev Deliberately models the native distinction: collectFeesFor is NOT an
/// operator API. The adapter must settle and withdraw, with payment to the vault.
contract BankrMockLedger {
    using SafeERC20 for IERC20;
    mapping(address => bool) public claimRestricted;
    mapping(address => mapping(address => bool)) public isClaimOperator;
    mapping(address => mapping(Currency => uint256)) public balances;
    mapping(bytes32 => mapping(address => uint256[2])) private _claimable;
    mapping(bytes32 => Currency) public quoteOf;
    mapping(bytes32 => bool) public quoteIs0;
    mapping(bytes32 => bool) public ctoEligible;

    function setClaimRestricted(bool value) external { claimRestricted[msg.sender] = value; }
    function setClaimOperator(address operator, bool value) external { isClaimOperator[msg.sender][operator] = value; }
    function setBucket(bytes32 id, address quote, bool side0, bool takeover) external {
        quoteOf[id] = Currency.wrap(quote);
        quoteIs0[id] = side0;
        ctoEligible[id] = takeover;
    }
    function credit(bytes32 id, address account, uint256 amount) external {
        _claimable[id][account][quoteIs0[id] ? 0 : 1] += amount;
    }
    function creditSettled(address account, address quote, uint256 amount) external {
        balances[account][Currency.wrap(quote)] += amount;
    }
    function claimable(bytes32 id, address account) external view returns (uint256, uint256) {
        return (_claimable[id][account][0], _claimable[id][account][1]);
    }
    function _allowed(address account) private view returns (bool) {
        return msg.sender == account || !claimRestricted[account] || isClaimOperator[account][msg.sender];
    }
    function settle(bytes32[] calldata ids, address[] calldata accounts) external {
        for (uint256 j; j < accounts.length; ++j) {
            if (!_allowed(accounts[j])) continue;
            for (uint256 i; i < ids.length; ++i) {
                uint256 side = quoteIs0[ids[i]] ? 0 : 1;
                uint256 amount = _claimable[ids[i]][accounts[j]][side];
                if (amount == 0) continue;
                _claimable[ids[i]][accounts[j]][side] = 0;
                balances[accounts[j]][quoteOf[ids[i]]] += amount;
            }
        }
    }
    function withdrawFor(address account, Currency[] calldata currencies) external {
        require(_allowed(account), "NotPushable");
        for (uint256 i; i < currencies.length; ++i) {
            uint256 amount = balances[account][currencies[i]];
            balances[account][currencies[i]] = 0;
            if (amount != 0) IERC20(Currency.unwrap(currencies[i])).safeTransfer(account, amount);
        }
    }
    function collectFeesFor(bytes32, address) external pure returns (uint128, uint128) {
        revert("NotProtocolSink");
    }
}

contract BankrMockEscrow {
    using SafeERC20 for IERC20;
    address public immutable token;
    address public immutable beneficiary;
    constructor(address token_, address beneficiary_) { token = token_; beneficiary = beneficiary_; }
    function release(uint256 amount) external {
        require(msg.sender == beneficiary, "recipient only");
        if (amount == 0) amount = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransfer(msg.sender, amount);
    }
}

contract BankrMockDistributor {
    mapping(address => bool) public rewardExcluded;
    function excludeSelf() external { rewardExcluded[msg.sender] = true; }
}

contract BankrMockVault {
    function prepare(address ledger, address adapter) external {
        IBankrNativeLedger(ledger).setClaimRestricted(true);
        IBankrNativeLedger(ledger).setClaimOperator(adapter, true);
    }
    function finish(address escrow, address distributor) external {
        IBankrNativeHolderRewards(distributor).excludeSelf();
        IBankrNativeVestingEscrow(escrow).release(0);
    }
    function claim(address adapter, address token, address quote) external {
        IFusionLaunchAdapter(adapter).claimRevenue(token, quote, address(this));
    }
}

contract BankrMockNativeFactory {
    using SafeERC20 for IERC20;
    address public immutable ledger;
    address public immutable hook;
    address public poolManager;
    address public weth;
    uint256 public devBuyOut;
    uint256 public spendBps = 10_000;
    bool public takeover;
    bool public badPool;
    bool public paused;
    bool public launchGated;
    bytes public lastLaunch;
    mapping(address => PoolKey) private _pool;
    mapping(address => bytes32) private _id;
    mapping(address => address) public escrowOf;
    mapping(address => address) public distributorOf;

    constructor(address ledger_) { ledger = ledger_; hook = address(this); poolManager = address(this); }
    function setPoolManager(address manager_) external { poolManager = manager_; }
    function setWeth(address weth_) external { weth = weth_; }
    function configure(uint256 out, uint256 spend, bool cto, bool bad) external {
        devBuyOut = out; spendBps = spend; takeover = cto; badPool = bad;
    }
    function predict(bytes32 salt) public view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(
            bytes1(0xff), address(this), salt, keccak256(type(BankrMockToken).creationCode))))));
    }
    function poolOf(address token) external view returns (bytes32, PoolKey memory) {
        return (_id[token], _pool[token]);
    }
    function launch(BankrTypes.LaunchParams calldata p) external payable returns (BankrTypes.LaunchResult memory r) {
        require(msg.value == 0, "ERC20 only");
        address vest = p.vestingRecipient == address(0) ? msg.sender : p.vestingRecipient;
        require(vest.code.length == 0 || p.allowCodeVestingRecipient, "InvalidVestingRecipient");
        require(p.allowOpenCodeFeeRecipients || BankrMockLedger(ledger).claimRestricted(p.feeRecipients[0].recipient),
            "OpenContractFeeRecipient");
        lastLaunch = abi.encode(p);
        BankrMockToken token = new BankrMockToken{salt: p.salt}();
        r.token = address(token);
        token.mint(address(this), p.totalSupply);
        r.vestingEscrow = address(new BankrMockEscrow(address(token), p.extraAllocations[0].recipient));
        token.transfer(r.vestingEscrow, p.extraAllocations[0].amount);
        r.distributor = address(new BankrMockDistributor());
        if (p.devBuyAmountIn != 0) {
            IERC20(p.quote).safeTransferFrom(msg.sender, address(this), p.devBuyAmountIn);
            uint256 refund = p.devBuyAmountIn - p.devBuyAmountIn * spendBps / 10_000;
            if (refund != 0) IERC20(p.quote).safeTransfer(msg.sender, refund);
            r.devBuyOut = devBuyOut;
            require(r.devBuyOut >= p.devBuyMinOut, "min buy");
            token.transfer(msg.sender, r.devBuyOut);
        }
        token.transfer(address(0xBEEF), token.balanceOf(address(this)));
        PoolKey memory key = PoolKey(
            Currency.wrap(p.quote < r.token ? p.quote : r.token),
            Currency.wrap(p.quote < r.token ? r.token : p.quote),
            0x800000, 200, IHooks(hook));
        r.poolId = PoolId.unwrap(PoolIdLibrary.toId(key));
        _id[r.token] = badPool ? bytes32(uint256(1)) : r.poolId;
        _pool[r.token] = key;
        escrowOf[r.token] = r.vestingEscrow;
        distributorOf[r.token] = r.distributor;
        BankrMockLedger(ledger).setBucket(keccak256(abi.encodePacked(r.poolId, "creator")),
            p.quote, p.quote < r.token, takeover);
        BankrMockLedger(ledger).setBucket(keccak256(abi.encodePacked(r.poolId, "decay")),
            p.quote, p.quote < r.token, false);
    }
}
