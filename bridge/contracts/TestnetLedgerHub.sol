// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReserveToken} from "./ReserveToken.sol";

interface IERC20Min {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title Arithmos Testnet Ledger hub
/// @notice The home of every test coin of the Arithmos Testnet Ledger, on Arithmos Testnet (7777001): tARITHM (the
///         chain's own coin) and the reserve tokens tArithmETH, tArithmBNB and tArithmUSDC. Each coin has one reserve
///         here, claims are paid from it, and a Ledger has one balance per coin. Other test chains are spokes: there a
///         coin is an ERC-20 the spoke mints and burns, backed 1:1 by what this hub holds locked for that spoke.
///
///         A Ledger (an account) is the last 20 bytes of the keccak256 hash of an ML-DSA-87 public key. Users sign
///         every action with that key in the browser; no EVM chain verifies ML-DSA-87 natively yet, so the bridge
///         attestors verify it off-chain and the relayer submits the action as an operation that 2 of the 3
///         attestors signed (EIP-712). The contract enforces the quorum, one-time operation IDs, account nonces,
///         balances, the daily claim limit and the backing per spoke: coins return from a spoke only up to the
///         amount locked for that spoke.
///
///         Coins moving between two spokes pass through the hub (FORWARD): the amount locked for the source spoke
///         moves to the destination spoke, without touching any Ledger balance here. Spokes join with an ADD_PEER
///         operation signed by 2 of the 3 attestors, so a new test chain needs no new hub.
///
///         There is no owner, pause or upgrade. Testnet only: these assets have no value.
contract TestnetLedgerHub {
    uint8 internal constant CLAIM = 1;
    uint8 internal constant OUT = 2;
    uint8 internal constant IN = 3;
    uint8 internal constant WITHDRAW = 4;
    uint8 internal constant TRANSFER = 5;
    uint8 internal constant ADD_PEER = 6;
    uint8 internal constant FORWARD = 7;

    /// @dev Field use per kind: FORWARD moves `amount` of `asset` locked for spoke `peerChainId` (the source) to the
    ///      spoke in `nonce` (the destination); ADD_PEER lists the chain in `peerChainId`.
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
        address token;       // address(0) for the native coin, otherwise the ReserveToken this hub deployed
        uint256 claimAmount; // per account per CLAIM_WINDOW
    }

    bytes32 public constant OP_TYPEHASH = keccak256(
        "Op(bytes32 id,uint8 kind,address account,bytes32 asset,uint256 amount,uint256 nonce,uint256 peerChainId,address peerAccount,address recipient)"
    );
    bytes32 public constant ACTION_TYPEHASH = keccak256(
        "ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)"
    );
    uint256 public constant THRESHOLD = 2;
    uint256 public constant CLAIM_WINDOW = 1 days;

    bytes32 public immutable DOMAIN_SEPARATOR;
    address public immutable attestor0;
    address public immutable attestor1;
    address public immutable attestor2;

    mapping(bytes32 => Asset) public assets;
    bytes32[] private assetIds;
    mapping(uint256 => bool) public isPeer;
    uint256[] private peerIds;
    mapping(address => mapping(bytes32 => uint256)) private ledger;
    mapping(address => uint256) public accountNonce;
    mapping(bytes32 => uint256) public pool;                          // reserve available for claims
    mapping(uint256 => mapping(bytes32 => uint256)) public lockedFor; // held here for balances on a spoke
    mapping(address => mapping(bytes32 => uint256)) public lastClaim;
    mapping(bytes32 => bool) public executed;

    event PeerAdded(bytes32 indexed opId, uint256 indexed chainId);
    event Deposited(address indexed account, bytes32 indexed asset, uint256 amount, address from);
    event PoolFunded(bytes32 indexed asset, uint256 amount, address from);
    event Claimed(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount);
    event SentOut(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, uint256 peerChainId, address peerAccount);
    event ReceivedIn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount);
    event Forwarded(bytes32 indexed opId, bytes32 indexed asset, uint256 amount, uint256 fromChainId, uint256 toChainId);
    event Transferred(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, address to);
    event Withdrawn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, address recipient);

    error UnknownAsset();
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

    /// @param peers      chain IDs of the first spokes
    /// @param native     true for the chain's own coin (its reserve comes in through fundPool), false for a reserve token
    /// @param reserves   supply of each reserve token, created once and held here as its reserve (0 for the native coin)
    constructor(
        uint256[] memory peers,
        address[3] memory attestors,
        bytes32[] memory ids,
        bool[] memory native,
        uint256[] memory claimAmounts,
        uint256[] memory reserves,
        string[] memory names,
        string[] memory symbols
    ) {
        require(
            attestors[0] != address(0) && attestors[1] != address(0) && attestors[2] != address(0)
                && attestors[0] != attestors[1] && attestors[0] != attestors[2] && attestors[1] != attestors[2],
            "attestors"
        );
        require(
            ids.length == native.length && ids.length == claimAmounts.length && ids.length == reserves.length
                && ids.length == names.length && ids.length == symbols.length,
            "lengths"
        );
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
        for (uint256 i = 0; i < peers.length; i++) _addPeer(peers[i]);
        for (uint256 i = 0; i < ids.length; i++) {
            require(!assets[ids[i]].listed, "duplicate");
            require(native[i] ? reserves[i] == 0 : reserves[i] > 0, "reserve");
            address token = native[i] ? address(0) : address(new ReserveToken(names[i], symbols[i], reserves[i]));
            assets[ids[i]] = Asset(true, token, claimAmounts[i]);
            assetIds.push(ids[i]);
            if (!native[i]) pool[ids[i]] = reserves[i];
        }
    }

    function listedAssets() external view returns (bytes32[] memory) {
        return assetIds;
    }

    function peers() external view returns (uint256[] memory) {
        return peerIds;
    }

    function balanceOf(address account, bytes32 asset) external view returns (uint256) {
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

    /// @notice Credits `amount` of a coin to a Ledger from the caller's wallet (native coin or approved reserve token).
    function deposit(address account, bytes32 asset, uint256 amount) external payable {
        if (account == address(0)) revert BadAccount();
        _pull(asset, amount);
        ledger[account][asset] += amount;
        emit Deposited(account, asset, amount, msg.sender);
    }

    /// @notice Adds to a coin's claim reserve.
    function fundPool(bytes32 asset, uint256 amount) external payable {
        _pull(asset, amount);
        pool[asset] += amount;
        emit PoolFunded(asset, amount, msg.sender);
    }

    function _pull(bytes32 asset, uint256 amount) private {
        Asset memory a = assets[asset];
        if (!a.listed) revert UnknownAsset();
        if (amount == 0) revert BadAmount();
        if (a.token == address(0)) {
            if (msg.value != amount) revert BadAmount();
        } else {
            if (msg.value != 0) revert BadAmount();
            uint256 before = IERC20Min(a.token).balanceOf(address(this));
            if (!IERC20Min(a.token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
            if (IERC20Min(a.token).balanceOf(address(this)) - before != amount) revert TransferFailed();
        }
    }

    /* ---------- attestor-signed operations ---------- */

    function execute(Op calldata op, bytes[] calldata signatures) external {
        if (executed[op.id]) revert AlreadyExecuted();
        if (_quorum(opDigest(op), signatures) < THRESHOLD) revert NotEnoughSignatures();
        executed[op.id] = true;

        if (op.kind == ADD_PEER) {
            _addPeer(op.peerChainId);
            emit PeerAdded(op.id, op.peerChainId);
            return;
        }
        Asset memory a = assets[op.asset];
        if (!a.listed) revert UnknownAsset();
        if (op.amount == 0) revert BadAmount();

        if (op.kind == FORWARD) {
            uint256 dest = op.nonce;
            if (!isPeer[op.peerChainId] || !isPeer[dest] || dest == op.peerChainId) revert WrongPeer();
            if (lockedFor[op.peerChainId][op.asset] < op.amount) revert NotBacked();
            lockedFor[op.peerChainId][op.asset] -= op.amount;
            lockedFor[dest][op.asset] += op.amount;
            emit Forwarded(op.id, op.asset, op.amount, op.peerChainId, dest);
            return;
        }
        if (op.account == address(0)) revert BadAccount();

        if (op.kind == CLAIM) {
            _useNonce(op);
            if (a.claimAmount == 0 || op.amount != a.claimAmount) revert BadAmount();
            uint256 last = lastClaim[op.account][op.asset];
            if (last != 0 && block.timestamp < last + CLAIM_WINDOW) revert ClaimTooSoon();
            lastClaim[op.account][op.asset] = block.timestamp;
            if (pool[op.asset] < op.amount) revert PoolEmpty();
            pool[op.asset] -= op.amount;
            ledger[op.account][op.asset] += op.amount;
            emit Claimed(op.id, op.account, op.asset, op.amount);
        } else if (op.kind == OUT) {
            _useNonce(op);
            if (!isPeer[op.peerChainId]) revert WrongPeer();
            if (op.peerAccount == address(0)) revert BadAccount();
            _debit(op.account, op.asset, op.amount);
            lockedFor[op.peerChainId][op.asset] += op.amount;
            emit SentOut(op.id, op.account, op.asset, op.amount, op.peerChainId, op.peerAccount);
        } else if (op.kind == IN) {
            if (!isPeer[op.peerChainId]) revert WrongPeer();
            if (lockedFor[op.peerChainId][op.asset] < op.amount) revert NotBacked();
            lockedFor[op.peerChainId][op.asset] -= op.amount;
            ledger[op.account][op.asset] += op.amount;
            emit ReceivedIn(op.id, op.account, op.asset, op.amount);
        } else if (op.kind == WITHDRAW) {
            _useNonce(op);
            if (op.recipient == address(0)) revert BadAccount();
            _debit(op.account, op.asset, op.amount);
            if (a.token == address(0)) {
                (bool ok,) = op.recipient.call{value: op.amount}("");
                if (!ok) revert TransferFailed();
            } else if (!IERC20Min(a.token).transfer(op.recipient, op.amount)) {
                revert TransferFailed();
            }
            emit Withdrawn(op.id, op.account, op.asset, op.amount, op.recipient);
        } else if (op.kind == TRANSFER) {
            _useNonce(op);
            if (op.peerChainId != 0 || op.peerAccount == address(0) || op.peerAccount == op.account) revert BadAccount();
            _debit(op.account, op.asset, op.amount);
            ledger[op.peerAccount][op.asset] += op.amount;
            emit Transferred(op.id, op.account, op.asset, op.amount, op.peerAccount);
        } else {
            revert BadKind();
        }
    }

    function _addPeer(uint256 chainId) private {
        if (chainId == 0 || chainId == block.chainid || isPeer[chainId]) revert WrongPeer();
        isPeer[chainId] = true;
        peerIds.push(chainId);
    }

    function _useNonce(Op calldata op) private {
        if (op.nonce != accountNonce[op.account]) revert WrongNonce();
        accountNonce[op.account] = op.nonce + 1;
    }

    function _debit(address account, bytes32 asset, uint256 amount) private {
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
