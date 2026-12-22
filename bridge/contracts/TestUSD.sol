// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title tUSD
/// @notice Test dollar for the Arithmos Testnet Bridge on Hegota devnet-0. The bridge mints it for
///         claims made in the bridge; anyone with a wallet can also claim 1,000 tUSD once every 24 hours.
///         It has no value.
contract TestUSD {
    string public constant name = "Test USD";
    string public constant symbol = "tUSD";
    uint8 public constant decimals = 18;
    uint256 public constant CLAIM_AMOUNT = 1_000e18;
    uint256 public constant CLAIM_WINDOW = 1 days;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) public lastClaim;
    address public immutable minter;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(address minter_) {
        minter = minter_;
    }

    /// @notice Only the bridge mints, for claims made inside the bridge.
    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "minter only");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function claim() external {
        require(lastClaim[msg.sender] == 0 || block.timestamp >= lastClaim[msg.sender] + CLAIM_WINDOW, "wait 24 hours");
        lastClaim[msg.sender] = block.timestamp;
        totalSupply += CLAIM_AMOUNT;
        balanceOf[msg.sender] += CLAIM_AMOUNT;
        emit Transfer(address(0), msg.sender, CLAIM_AMOUNT);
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
        require(to != address(0), "to");
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
