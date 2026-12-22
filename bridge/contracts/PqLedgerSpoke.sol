// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BridgedToken} from "./BridgedToken.sol";

/// @title Arithmos Testnet post-quantum Ledger spoke on BNB Smart Chain testnet
/// @notice The Arithmos Testnet Ledger coins on BNB Smart Chain testnet, held by Ledgers whose every action is
///         verified on-chain with ML-DSA-65 (NIST FIPS 204) through the chain's BEP-736 precompile. Each coin is an
///         ERC-20 this contract deploys and alone mints, burns and moves (BridgedToken), backed 1:1 by what the hub
///         on Arithmos Testnet holds locked for this chain.
///
///         A Ledger has the same address here as on every other chain: its ML-DSA-87 address. Because this chain
///         verifies ML-DSA-65, each Ledger links one ML-DSA-65 key (derived from its ML-DSA-87 key) to its address
///         once. The link is an operation 2 of the 3 bridge attestors sign after checking the Ledger's ML-DSA-87
///         signature over it, and it can never be changed. After that, a Ledger sends, withdraws or bridges back only
///         with an ML-DSA-65 signature over the action hash, and this contract checks that signature itself: no
///         attestor, relayer or other key can authorize a Ledger's action. Anyone may submit a signed action and pay
///         its gas.
///
///         Coins arrive as an operation 2 of the 3 bridge attestors signed (EIP-712), because a chain cannot read
///         another chain's state: the attestors confirm that the hub locked the coins for this chain. Coins leaving
///         name their destination chain; the hub checks it and holds the backing.
///
///         There is no owner, pause or upgrade. Testnet only: these assets have no value.
contract PqLedgerSpoke {
    uint8 internal constant OUT = 2;
    uint8 internal constant IN = 3;
    uint8 internal constant WITHDRAW = 4;
    uint8 internal constant TRANSFER = 5;
    uint8 internal constant LINK = 8;

    /// @notice ML-DSA-65 sizes (FIPS 204).
    uint256 public constant PUBLIC_KEY_BYTES = 1952;
    uint256 public constant SIGNATURE_BYTES = 3309;

    struct Op {
        bytes32 id;
        uint8 kind;
        address account;
        bytes32 asset;       // LINK: the keccak256 hash of the ML-DSA-65 public key
        uint256 amount;
        uint256 nonce;
        uint256 peerChainId;
        address peerAccount;
        address recipient;
    }

    /// @notice A Ledger's action, signed with its ML-DSA-65 key.
    struct Action {
        uint8 kind;          // OUT, WITHDRAW or TRANSFER
        bytes32 asset;
        uint256 amount;
        uint256 nonce;       // the Ledger's next nonce
        address peerAccount; // OUT: the receiving Ledger on Arithmos; TRANSFER: the receiving Ledger here
        address recipient;   // WITHDRAW: the wallet that receives the ERC-20
        uint256 peerChainId; // OUT: the destination chain (the hub, or another spoke through the hub)
    }

    bytes32 public constant OP_TYPEHASH = keccak256(
        "Op(bytes32 id,uint8 kind,address account,bytes32 asset,uint256 amount,uint256 nonce,uint256 peerChainId,address peerAccount,address recipient)"
    );
    bytes32 public constant ACTION_TYPEHASH = keccak256(
        "ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)"
    );
    uint256 public constant THRESHOLD = 2;

    /// @notice The ML-DSA-65 verification precompile (BEP-736): input is public key | 32-byte message | signature,
    ///         with the FIPS 204 empty context; it returns a 32-byte word, 1 for a valid signature.
    address public immutable verifier;
    /// @notice Chain ID of the hub (Arithmos Testnet).
    uint256 public immutable hubChainId;
    mapping(bytes32 => BridgedToken) public tokens;
    bytes32[] private assetIds;
    bytes32 public immutable DOMAIN_SEPARATOR;
    address public immutable attestor0;
    address public immutable attestor1;
    address public immutable attestor2;

    mapping(address => uint256) public accountNonce;
    mapping(bytes32 => bool) public executed;
    /// @notice The Ledger an ML-DSA-65 key (by its keccak256 hash) acts for, and the key linked to each Ledger.
    mapping(bytes32 => address) public ledgerOfKey;
    mapping(address => bytes32) public keyOf;

    event SentOut(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, uint256 peerChainId, address peerAccount);
    event ReceivedIn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount);
    event Transferred(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, address to);
    event Withdrawn(bytes32 indexed opId, address indexed account, bytes32 indexed asset, uint256 amount, address recipient);
    event Linked(bytes32 indexed opId, address indexed account, bytes32 keyHash);
    event PostQuantumVerified(bytes32 indexed opId, address indexed account, bytes32 actionHash);

    error BadAmount();
    error BadAccount();
    error BadKind();
    error BadKey();
    error NotLinked();
    error BadSignature();
    error WrongPeer();
    error WrongNonce();
    error UnknownAsset();
    error AlreadyExecuted();
    error NotEnoughSignatures();
    error InsufficientBalance();

    constructor(address verifier_, uint256 hub, address[3] memory attestors, bytes32[] memory ids, string[] memory names, string[] memory symbols) {
        require(verifier_ != address(0), "verifier");
        require(hub != block.chainid && hub != 0, "hub");
        require(ids.length == names.length && ids.length == symbols.length, "lengths");
        require(
            attestors[0] != address(0) && attestors[1] != address(0) && attestors[2] != address(0)
                && attestors[0] != attestors[1] && attestors[0] != attestors[2] && attestors[1] != attestors[2],
            "attestors"
        );
        verifier = verifier_;
        hubChainId = hub;
        attestor0 = attestors[0];
        attestor1 = attestors[1];
        attestor2 = attestors[2];
        for (uint256 i = 0; i < ids.length; i++) {
            require(address(tokens[ids[i]]) == address(0), "duplicate");
            tokens[ids[i]] = new BridgedToken(names[i], symbols[i]);
            assetIds.push(ids[i]);
        }
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Arithmos Testnet Ledger Bridge"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /* ---------- views ---------- */

    /// @notice The Ledger an ML-DSA-65 public key is linked to (zero if none).
    function ledgerOf(bytes calldata publicKey) public view returns (address) {
        if (publicKey.length != PUBLIC_KEY_BYTES) revert BadKey();
        return ledgerOfKey[keccak256(publicKey)];
    }

    function listedAssets() external view returns (bytes32[] memory) {
        return assetIds;
    }

    function balanceOf(address account, bytes32 assetId) external view returns (uint256) {
        BridgedToken token = tokens[assetId];
        return address(token) == address(0) ? 0 : token.balanceOf(account);
    }

    function tokenOf(bytes32 assetId) external view returns (address) {
        return address(tokens[assetId]);
    }

    /// @notice The 32-byte message a Ledger's ML-DSA-65 key signs for an action.
    function actionHash(
        address account,
        uint256 nonce,
        uint8 kind,
        bytes32 assetId,
        uint256 amount,
        uint256 peer,
        address peerAccount,
        address recipient
    ) public view returns (bytes32) {
        return keccak256(abi.encode(ACTION_TYPEHASH, block.chainid, address(this), account, nonce, kind, assetId, amount, peer, peerAccount, recipient));
    }

    function opDigest(Op calldata op) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(OP_TYPEHASH, op.id, op.kind, op.account, op.asset, op.amount, op.nonce, op.peerChainId, op.peerAccount, op.recipient)
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }

    /// @notice Whether `signature` is a valid ML-DSA-65 signature of `message` by `publicKey`, checked by the precompile.
    function verify(bytes calldata publicKey, bytes32 message, bytes calldata signature) public view returns (bool) {
        if (publicKey.length != PUBLIC_KEY_BYTES || signature.length != SIGNATURE_BYTES) return false;
        (bool ok, bytes memory out) = verifier.staticcall(abi.encodePacked(publicKey, message, signature));
        // A chain without the precompile answers an empty success; only an explicit 1 counts.
        return ok && out.length == 32 && abi.decode(out, (uint256)) == 1;
    }

    /* ---------- Ledger actions, verified on-chain with ML-DSA-65 ---------- */

    function act(Action calldata a, bytes calldata publicKey, bytes calldata signature) external {
        address account = ledgerOf(publicKey);
        if (account == address(0)) revert NotLinked();
        BridgedToken token = tokens[a.asset];
        if (address(token) == address(0)) revert UnknownAsset();
        if (a.amount == 0) revert BadAmount();
        if (a.nonce != accountNonce[account]) revert WrongNonce();
        if (a.kind == OUT && (a.peerChainId == 0 || a.peerChainId == block.chainid)) revert WrongPeer();
        bytes32 message = _message(account, a);
        if (!verify(publicKey, message, signature)) revert BadSignature();

        accountNonce[account] = a.nonce + 1;
        bytes32 opId = keccak256(abi.encode("user", block.chainid, account, a.nonce));
        executed[opId] = true;
        emit PostQuantumVerified(opId, account, message);

        if (token.balanceOf(account) < a.amount) revert InsufficientBalance();
        if (a.kind == OUT) {
            if (a.peerAccount == address(0)) revert BadAccount();
            token.burn(account, a.amount);
            emit SentOut(opId, account, a.asset, a.amount, a.peerChainId, a.peerAccount);
        } else if (a.kind == TRANSFER) {
            if (a.peerAccount == address(0) || a.peerAccount == account) revert BadAccount();
            token.move(account, a.peerAccount, a.amount);
            emit Transferred(opId, account, a.asset, a.amount, a.peerAccount);
        } else if (a.kind == WITHDRAW) {
            if (a.recipient == address(0)) revert BadAccount();
            token.move(account, a.recipient, a.amount);
            emit Withdrawn(opId, account, a.asset, a.amount, a.recipient);
        } else {
            revert BadKind();
        }
    }

    /// @dev The action hash of `a` by `account` (the destination chain is part of it only for OUT).
    function _message(address account, Action calldata a) private view returns (bytes32) {
        return keccak256(
            abi.encode(
                ACTION_TYPEHASH, block.chainid, address(this), account, a.nonce, a.kind, a.asset, a.amount,
                a.kind == OUT ? a.peerChainId : 0, a.peerAccount, a.recipient
            )
        );
    }

    /* ---------- links and coins arriving through the hub, confirmed by 2 of 3 attestors ---------- */

    function execute(Op calldata op, bytes[] calldata signatures) external {
        if (executed[op.id]) revert AlreadyExecuted();
        if (_quorum(opDigest(op), signatures) < THRESHOLD) revert NotEnoughSignatures();
        if (op.kind == LINK) {
            // A Ledger's ML-DSA-65 key, linked once and for good.
            if (op.account == address(0) || op.asset == bytes32(0)) revert BadAccount();
            if (keyOf[op.account] != bytes32(0) || ledgerOfKey[op.asset] != address(0)) revert BadKey();
            executed[op.id] = true;
            keyOf[op.account] = op.asset;
            ledgerOfKey[op.asset] = op.account;
            emit Linked(op.id, op.account, op.asset);
            return;
        }
        if (op.kind != IN) revert BadKind();
        BridgedToken token = tokens[op.asset];
        if (address(token) == address(0)) revert UnknownAsset();
        if (op.account == address(0)) revert BadAccount();
        if (op.amount == 0) revert BadAmount();
        executed[op.id] = true;
        token.mint(op.account, op.amount);
        emit ReceivedIn(op.id, op.account, op.asset, op.amount);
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
