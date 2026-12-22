// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BridgedToken} from "./BridgedToken.sol";

/// @title Arithmos Testnet Ledger spoke
/// @notice The Arithmos Testnet Ledger on a test chain other than Arithmos (Hegota devnet, for example). Every coin
///         here is an ERC-20 this contract deploys and alone mints, burns and moves for Ledgers (BridgedToken),
///         backed 1:1 by what the hub on Arithmos Testnet holds locked for this chain. A Ledger's balance is its
///         token balance, so it shows on the chain's explorer under the coin's own name.
///
///         A Ledger signs every action with its ML-DSA-87 key; this chain cannot verify ML-DSA-87, so the bridge
///         attestors verify it off-chain and the relayer submits the action as an operation that 2 of the 3
///         attestors signed (EIP-712). The contract enforces the quorum, one-time operation IDs, account nonces and
///         balances. Coins leaving name their destination chain; the hub on Arithmos checks it and holds the backing.
///
///         There is no owner, pause or upgrade. Testnet only: these assets have no value.
contract TestnetLedgerSpoke {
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

    bytes32 public constant OP_TYPEHASH = keccak256(
        "Op(bytes32 id,uint8 kind,address account,bytes32 asset,uint256 amount,uint256 nonce,uint256 peerChainId,address peerAccount,address recipient)"
    );
    bytes32 public constant ACTION_TYPEHASH = keccak256(
        "ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)"
    );
    uint256 public constant THRESHOLD = 2;

    /// @notice Chain ID of the hub (Arithmos Testnet).
    uint256 public immutable hubChainId;
    bytes32 public immutable DOMAIN_SEPARATOR;
    address public immutable attestor0;
    address public immutable attestor1;
    address public immutable attestor2;

    mapping(bytes32 => BridgedToken) public tokens;
    bytes32[] private assetIds;
    mapping(address => uint256) public accountNonce;
    mapping(bytes32 => bool) public executed;

    event SentOut(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, uint256 peerChainId, address peerAccount);
    event ReceivedIn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount);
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

    constructor(uint256 hub, address[3] memory attestors, bytes32[] memory ids, string[] memory names, string[] memory symbols) {
        require(hub != block.chainid && hub != 0, "hub");
        require(
            attestors[0] != address(0) && attestors[1] != address(0) && attestors[2] != address(0)
                && attestors[0] != attestors[1] && attestors[0] != attestors[2] && attestors[1] != attestors[2],
            "attestors"
        );
        require(ids.length == names.length && ids.length == symbols.length, "lengths");
        hubChainId = hub;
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
            require(address(tokens[ids[i]]) == address(0), "duplicate");
            tokens[ids[i]] = new BridgedToken(names[i], symbols[i]);
            assetIds.push(ids[i]);
        }
    }

    function listedAssets() external view returns (bytes32[] memory) {
        return assetIds;
    }

    function balanceOf(address account, bytes32 asset) external view returns (uint256) {
        BridgedToken token = tokens[asset];
        return address(token) == address(0) ? 0 : token.balanceOf(account);
    }

    function tokenOf(bytes32 asset) external view returns (address) {
        return address(tokens[asset]);
    }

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

    function execute(Op calldata op, bytes[] calldata signatures) external {
        if (executed[op.id]) revert AlreadyExecuted();
        if (_quorum(opDigest(op), signatures) < THRESHOLD) revert NotEnoughSignatures();
        BridgedToken token = tokens[op.asset];
        if (address(token) == address(0)) revert UnknownAsset();
        if (op.account == address(0)) revert BadAccount();
        if (op.amount == 0) revert BadAmount();
        executed[op.id] = true;

        if (op.kind == OUT) {
            _useNonce(op);
            if (op.peerChainId == 0 || op.peerChainId == block.chainid) revert WrongPeer();
            if (op.peerAccount == address(0)) revert BadAccount();
            if (token.balanceOf(op.account) < op.amount) revert InsufficientBalance();
            token.burn(op.account, op.amount);
            emit SentOut(op.id, op.account, op.asset, op.amount, op.peerChainId, op.peerAccount);
        } else if (op.kind == IN) {
            token.mint(op.account, op.amount);
            emit ReceivedIn(op.id, op.account, op.asset, op.amount);
        } else if (op.kind == WITHDRAW) {
            _useNonce(op);
            if (op.recipient == address(0)) revert BadAccount();
            if (token.balanceOf(op.account) < op.amount) revert InsufficientBalance();
            token.move(op.account, op.recipient, op.amount);
            emit Withdrawn(op.id, op.account, op.asset, op.amount, op.recipient);
        } else if (op.kind == TRANSFER) {
            _useNonce(op);
            if (op.peerChainId != 0 || op.peerAccount == address(0) || op.peerAccount == op.account) revert BadAccount();
            if (token.balanceOf(op.account) < op.amount) revert InsufficientBalance();
            token.move(op.account, op.peerAccount, op.amount);
            emit Transferred(op.id, op.account, op.asset, op.amount, op.peerAccount);
        } else {
            revert BadKind();
        }
    }

    function _useNonce(Op calldata op) private {
        if (op.nonce != accountNonce[op.account]) revert WrongNonce();
        accountNonce[op.account] = op.nonce + 1;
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
