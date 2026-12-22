// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Bridged test token
/// @notice The ERC-20 form of an Arithmos Testnet Ledger coin on a spoke chain (Hegota devnet, BNB Smart Chain
///         testnet). Only the spoke contract that deployed it mints, burns and moves it for Ledgers; anyone holding
///         it in a wallet transfers it like any ERC-20. Sending it to a Ledger address credits that Ledger. Every
///         token is backed 1:1 by the coin the hub on Arithmos Testnet holds locked for this chain. It has no value.
contract BridgedToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public immutable bridge;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
        bridge = msg.sender;
    }

    modifier onlyBridge() {
        require(msg.sender == bridge, "bridge only");
        _;
    }

    function mint(address to, uint256 value) external onlyBridge {
        require(to != address(0), "zero address");
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function burn(address from, uint256 value) external onlyBridge {
        uint256 balance = balanceOf[from];
        require(balance >= value, "balance");
        balanceOf[from] = balance - value;
        totalSupply -= value;
        emit Transfer(from, address(0), value);
    }

    /// @notice Moves tokens for a Ledger, after the bridge checked its ML-DSA-87 authorization.
    function move(address from, address to, uint256 value) external onlyBridge {
        _move(from, to, value);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= value, "allowance");
            allowance[from][msg.sender] = allowed - value;
        }
        _move(from, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) private {
        require(to != address(0), "zero address");
        uint256 balance = balanceOf[from];
        require(balance >= value, "balance");
        balanceOf[from] = balance - value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
