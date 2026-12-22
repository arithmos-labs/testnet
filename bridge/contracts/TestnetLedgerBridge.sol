// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BridgedToken} from "./BridgedToken.sol";

interface ITestUSD {
    function mint(address to, uint256 amount) external;
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title Arithmos Testnet Ledger Bridge
/// @notice Walletless bridge between Arithmos Testnet (7777001) and Hegota devnet-0 (705632405).
///         An account (a Ledger address) is the last 20 bytes of the keccak256 hash of an ML-DSA-87 public key,
///         derived like an Ethereum address: users never need an EVM wallet.
///         A coin on its home chain (tETH and tUSD on Hegota, tARITHM on Arithmos) is held by this contract and
///         credited to Ledgers here. A coin away from its home chain is an ERC-20 this contract deploys and alone
///         mints (BridgedToken), so a Ledger's balance shows on the explorer under the coin's own name.
///
///         Users sign every action with their ML-DSA-87 key in the browser. No EVM chain verifies ML-DSA-87
///         natively yet, so the bridge attestors verify it off-chain; the relayer then submits the action as an
///         operation that 2 of the 3 attestors signed (EIP-712). The contract enforces the quorum, one-time
///         operation IDs, account nonces, balances, the daily claim limit and the backing of every asset:
///         an asset returns to its home chain only up to the amount locked there for the peer chain.
///
///         There is no owner, pause or upgrade. Testnet only: these assets have no value.
contract TestnetLedgerBridge {
    uint8 internal constant CLAIM = 1;
    uint8 internal constant OUT = 2;
    uint8 internal constant IN = 3;
    uint8 internal constant WITHDRAW = 4;
    uint8 internal constant TRANSFER = 5;

    struct Op {
        bytes32 id;
        uint8 kind;
        address account;
        bytes32 asset;
        uint256 amount;
        uint256 nonce;
        uint256 peerChainId;
        address peerAccount;
        address recipient;
    }

    struct Asset {
        bool listed;
        bool home;        // canonical on this chain: backed by real coins or tokens held here
        address token;    // home ERC-20, address(0) for the native home coin, or the BridgedToken of a peer asset
        bool mintable;    // home ERC-20 this bridge mints for claims (tUSD)
        uint256 claimAmount; // per account per CLAIM_WINDOW; 0 = not claimable here
    }

    bytes32 public constant OP_TYPEHASH = keccak256(
        "Op(bytes32 id,uint8 kind,address account,bytes32 asset,uint256 amount,uint256 nonce,uint256 peerChainId,address peerAccount,address recipient)"
    );
    bytes32 public constant ACTION_TYPEHASH = keccak256(
        "ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)"
    );
    uint256 public constant THRESHOLD = 2;
    uint256 public constant CLAIM_WINDOW = 1 days;

    uint256 public immutable peerChainId;
    bytes32 public immutable DOMAIN_SEPARATOR;
    address public immutable attestor0;
    address public immutable attestor1;
    address public immutable attestor2;

    mapping(bytes32 => Asset) public assets;
    bytes32[] private assetIds;
    mapping(address => mapping(bytes32 => uint256)) private ledger; // home assets: account => asset => amount
    mapping(address => uint256) public accountNonce;
    mapping(bytes32 => uint256) public pool;          // home asset available for claims
    mapping(bytes32 => uint256) public lockedForPeer; // home asset held for balances on the peer chain
    mapping(address => mapping(bytes32 => uint256)) public lastClaim;
    mapping(bytes32 => bool) public executed;

    event Deposited(address indexed account, bytes32 indexed asset, uint256 amount, address from);
    event PoolFunded(bytes32 indexed asset, uint256 amount, address from);
    event Claimed(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount);
    event SentOut(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, uint256 peerChainId, address peerAccount);
    event ReceivedIn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount);
    event Transferred(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, address to);
    event Withdrawn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, address recipient);

    error UnknownAsset();
    error NotHomeAsset();
    error BadAmount();
    error BadAccount();
    error BadKind();
    error WrongPeer();
    error WrongNonce();
    error AlreadyExecuted();
    error NotEnoughSignatures();
    error InsufficientBalance();
    error PoolEmpty();
    error NotBacked();
    error ClaimTooSoon();
    error TransferFailed();

    constructor(
        uint256 peer,
        address[3] memory attestors,
        bytes32[] memory ids,
        bool[] memory home,
        address[] memory tokens,
        bool[] memory mintable,
        uint256[] memory claimAmounts,
        string[] memory names,
        string[] memory symbols
    ) {
        require(peer != block.chainid && peer != 0, "peer");
        require(
            attestors[0] != address(0) && attestors[1] != address(0) && attestors[2] != address(0)
                && attestors[0] != attestors[1] && attestors[0] != attestors[2] && attestors[1] != attestors[2],
            "attestors"
        );
        require(
            ids.length == home.length && ids.length == tokens.length && ids.length == mintable.length && ids.length == claimAmounts.length
                && ids.length == names.length && ids.length == symbols.length,
            "lengths"
        );
        peerChainId = peer;
        attestor0 = attestors[0];
        attestor1 = attestors[1];
        attestor2 = attestors[2];
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Arithmos Testnet Ledger Bridge"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
        for (uint256 i = 0; i < ids.length; i++) {
            require(!assets[ids[i]].listed, "duplicate");
            require(home[i] || (tokens[i] == address(0) && !mintable[i] && claimAmounts[i] == 0), "peer asset");
            require(!mintable[i] || tokens[i] != address(0), "mintable token");
            // Away from home, the coin is a BridgedToken this bridge deploys and alone mints.
            address token = home[i] ? tokens[i] : address(new BridgedToken(names[i], symbols[i]));
            assets[ids[i]] = Asset(true, home[i], token, mintable[i], claimAmounts[i]);
            assetIds.push(ids[i]);
        }
    }

    function listedAssets() external view returns (bytes32[] memory) {
        return assetIds;
    }

    /// @notice A Ledger's balance: held here for a home asset, the BridgedToken balance for a peer asset.
    function balanceOf(address account, bytes32 asset) public view returns (uint256) {
        Asset memory a = assets[asset];
        if (a.listed && !a.home) return BridgedToken(a.token).balanceOf(account);
        return ledger[account][asset];
    }

    function tokenOf(bytes32 asset) external view returns (address) {
        return assets[asset].token;
    }

    /// @notice The hash a user's ML-DSA-87 key signs for an action (checked off-chain by the attestors).
    function actionHash(
        address account,
        uint256 nonce,
        uint8 kind,
        bytes32 asset,
        uint256 amount,
        uint256 peer,
        address peerAccount,
        address recipient
    ) external view returns (bytes32) {
        return keccak256(abi.encode(ACTION_TYPEHASH, block.chainid, address(this), account, nonce, kind, asset, amount, peer, peerAccount, recipient));
    }

    function opDigest(Op calldata op) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(OP_TYPEHASH, op.id, op.kind, op.account, op.asset, op.amount, op.nonce, op.peerChainId, op.peerAccount, op.recipient)
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }

    /* ---------- open to anyone: funding ---------- */

    /// @notice Credits `amount` to `account` from the caller's wallet: a home asset is paid in (native coin or
    ///         approved ERC-20); a peer asset's BridgedToken is moved from the caller to the Ledger. Sending
    ///         BridgedTokens straight to a Ledger address with transfer() credits it too.
    function deposit(address account, bytes32 asset, uint256 amount) external payable {
        if (account == address(0)) revert BadAccount();
        Asset memory a = assets[asset];
        if (a.listed && !a.home) {
            if (msg.value != 0 || amount == 0) revert BadAmount();
            BridgedToken(a.token).move(msg.sender, account, amount);
        } else {
            _pullHome(asset, amount);
            ledger[account][asset] += amount;
        }
        emit Deposited(account, asset, amount, msg.sender);
    }

    /// @notice Adds a home asset to the claim pool.
    function fundPool(bytes32 asset, uint256 amount) external payable {
        _pullHome(asset, amount);
        pool[asset] += amount;
        emit PoolFunded(asset, amount, msg.sender);
    }

    function _pullHome(bytes32 asset, uint256 amount) private {
        Asset memory a = assets[asset];
        if (!a.listed) revert UnknownAsset();
        if (!a.home) revert NotHomeAsset();
        if (amount == 0) revert BadAmount();
        if (a.token == address(0)) {
            if (msg.value != amount) revert BadAmount();
        } else {
            if (msg.value != 0) revert BadAmount();
            uint256 before = ITestUSD(a.token).balanceOf(address(this));
            if (!ITestUSD(a.token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
            if (ITestUSD(a.token).balanceOf(address(this)) - before != amount) revert TransferFailed();
        }
    }

    /* ---------- attestor-signed operations ---------- */

    function execute(Op calldata op, bytes[] calldata signatures) external {
        if (executed[op.id]) revert AlreadyExecuted();
        if (_quorum(opDigest(op), signatures) < THRESHOLD) revert NotEnoughSignatures();
        Asset memory a = assets[op.asset];
        if (!a.listed) revert UnknownAsset();
        if (op.account == address(0)) revert BadAccount();
        if (op.amount == 0) revert BadAmount();
        executed[op.id] = true;

        if (op.kind == CLAIM) {
            _useNonce(op);
            if (!a.home || a.claimAmount == 0 || op.amount != a.claimAmount) revert BadAmount();
            uint256 last = lastClaim[op.account][op.asset];
            if (last != 0 && block.timestamp < last + CLAIM_WINDOW) revert ClaimTooSoon();
            lastClaim[op.account][op.asset] = block.timestamp;
            if (a.mintable) {
                ITestUSD(a.token).mint(address(this), op.amount);
            } else {
                if (pool[op.asset] < op.amount) revert PoolEmpty();
                pool[op.asset] -= op.amount;
            }
            ledger[op.account][op.asset] += op.amount;
            emit Claimed(op.id, op.account, op.asset, op.amount);
        } else if (op.kind == OUT) {
            _useNonce(op);
            if (op.peerChainId != peerChainId) revert WrongPeer();
            if (op.peerAccount == address(0)) revert BadAccount();
            _debit(op.account, op.asset, a, op.amount);
            if (a.home) lockedForPeer[op.asset] += op.amount;
            emit SentOut(op.id, op.account, op.asset, op.amount, op.peerChainId, op.peerAccount);
        } else if (op.kind == IN) {
            if (op.peerChainId != peerChainId) revert WrongPeer();
            if (a.home) {
                if (lockedForPeer[op.asset] < op.amount) revert NotBacked();
                lockedForPeer[op.asset] -= op.amount;
            }
            if (a.home) ledger[op.account][op.asset] += op.amount;
            else BridgedToken(a.token).mint(op.account, op.amount);
            emit ReceivedIn(op.id, op.account, op.asset, op.amount);
        } else if (op.kind == WITHDRAW) {
            _useNonce(op);
            if (op.recipient == address(0)) revert BadAccount();
            if (!a.home) {
                // A peer asset leaves as its BridgedToken, into the wallet.
                if (BridgedToken(a.token).balanceOf(op.account) < op.amount) revert InsufficientBalance();
                BridgedToken(a.token).move(op.account, op.recipient, op.amount);
            } else {
                _debit(op.account, op.asset, a, op.amount);
                if (a.token == address(0)) {
                    (bool ok,) = op.recipient.call{value: op.amount}("");
                    if (!ok) revert TransferFailed();
                } else if (!ITestUSD(a.token).transfer(op.recipient, op.amount)) {
                    revert TransferFailed();
                }
            }
            emit Withdrawn(op.id, op.account, op.asset, op.amount, op.recipient);
        } else if (op.kind == TRANSFER) {
            _useNonce(op);
            if (op.peerChainId != 0 || op.peerAccount == address(0) || op.peerAccount == op.account) revert BadAccount();
            if (a.home) {
                _debit(op.account, op.asset, a, op.amount);
                ledger[op.peerAccount][op.asset] += op.amount;
            } else {
                if (BridgedToken(a.token).balanceOf(op.account) < op.amount) revert InsufficientBalance();
                BridgedToken(a.token).move(op.account, op.peerAccount, op.amount);
            }
            emit Transferred(op.id, op.account, op.asset, op.amount, op.peerAccount);
        } else {
            revert BadKind();
        }
    }

    function _useNonce(Op calldata op) private {
        if (op.nonce != accountNonce[op.account]) revert WrongNonce();
        accountNonce[op.account] = op.nonce + 1;
    }

    function _debit(address account, bytes32 asset, Asset memory a, uint256 amount) private {
        if (!a.home) {
            if (BridgedToken(a.token).balanceOf(account) < amount) revert InsufficientBalance();
            BridgedToken(a.token).burn(account, amount);
            return;
        }
        uint256 balance = ledger[account][asset];
        if (balance < amount) revert InsufficientBalance();
        ledger[account][asset] = balance - amount;
    }

    function _quorum(bytes32 digest, bytes[] calldata signatures) private view returns (uint256 count) {
        uint256 seen;
        for (uint256 i = 0; i < signatures.length; i++) {
            uint256 bit = _attestorBit(_recover(digest, signatures[i]));
            if (bit != 0 && seen & bit == 0) {
                seen |= bit;
                count++;
            }
        }
    }

    function _attestorBit(address signer) private view returns (uint256) {
        if (signer == address(0)) return 0;
        if (signer == attestor0) return 1;
        if (signer == attestor1) return 2;
        if (signer == attestor2) return 4;
        return 0;
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
