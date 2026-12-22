// Networks and assets of the Arithmos Testnet Ledger. Arithmos Testnet is the hub: every coin's home and reserve is
// there, and claims are paid there. Other test chains are spokes, where the coins are ERC-20 tokens the spoke mints.
// Testnet only: nothing here has value.
import { id } from "ethers";

export const ARITHMOS = {
  key: "arithmos",
  chainId: 7_777_001,
  name: "Arithmos Testnet",
  short: "Arithmos",
  rpcUrl: process.env.BRIDGE_ARITHMOS_RPC_URL || "https://testnet-rpc.arithmos.fun",
  publicRpcUrl: "https://testnet-rpc.arithmos.fun",
  explorer: "https://testnet-explorer.arithmos.fun",
  explorerTx: (hash) => `https://testnet-explorer.arithmos.fun/#tx/${hash}`,
  explorerAddress: (address) => `https://testnet-explorer.arithmos.fun/#address/${address}`,
  native: { name: "Test ARITHM", symbol: "tARITHM", decimals: 18 },
  confirmations: 1,
  scheme: "ML-DSA-87",
  hub: true,
};

export const HEGOTA = {
  key: "hegota",
  chainId: 705_632_405,
  name: "Hegotá devnet-0",
  short: "Hegotá",
  rpcUrl: process.env.BRIDGE_HEGOTA_RPC_URL || "https://rpc.hegota-devnet-0.ethpandaops.io",
  publicRpcUrl: "https://rpc.hegota-devnet-0.ethpandaops.io",
  explorer: "https://dora.hegota-devnet-0.ethpandaops.io",
  explorerTx: (hash) => `https://dora.hegota-devnet-0.ethpandaops.io/tx/${hash}?v=transfers`,
  explorerAddress: (address) => `https://dora.hegota-devnet-0.ethpandaops.io/search?q=${address}`,
  native: { name: "Ether", symbol: "ETH", decimals: 18 },
  confirmations: 2,
  scheme: "ML-DSA-87",
};

// BNB Smart Chain testnet (Chapel). Since the Hooke hard fork (BEP-736) it verifies ML-DSA-65 signatures natively at
// 0x71, so a Ledger's actions there are checked on-chain by the spoke (contracts/PqLedgerSpoke.sol).
export const BSC_TESTNET = {
  key: "bsc",
  chainId: 97,
  name: "BNB Smart Chain Testnet",
  short: "BNB Chapel",
  rpcUrl: process.env.BRIDGE_BSC_RPC_URL || "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  publicRpcUrl: "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  explorer: "https://testnet.bscscan.com",
  explorerTx: (hash) => `https://testnet.bscscan.com/tx/${hash}`,
  explorerAddress: (address) => `https://testnet.bscscan.com/address/${address}`,
  native: { name: "Test BNB", symbol: "tBNB", decimals: 18 },
  confirmations: 3,
  scheme: "ML-DSA-65",
  pq: true,
  mlDsa65Verifier: "0x0000000000000000000000000000000000000071",
};

export const HUB = ARITHMOS;
export const SPOKES = [HEGOTA, BSC_TESTNET];
export const CHAINS = [HUB, ...SPOKES];
export const chainById = (chainId) => CHAINS.find((chain) => chain.chainId === Number(chainId));

// Every coin's home is the hub. native: the hub chain's own coin (its reserve is paid in with fundPool);
// otherwise a reserve token whose whole supply the hub creates at deployment. claim: once every 24 hours.
export const RESERVE = "10000000";
export const ASSETS = [
  { symbol: "tARITHM", name: "Test ARITHM", native: true, claim: "100" },
  { symbol: "tArithmETH", name: "Arithmos Test ETH", native: false, claim: "1" },
  { symbol: "tArithmBNB", name: "Arithmos Test BNB", native: false, claim: "1" },
  { symbol: "tArithmUSDC", name: "Arithmos Test USDC", native: false, claim: "1000" },
].map((asset) => ({ ...asset, id: id(asset.symbol) }));
export const assetById = (assetId) => ASSETS.find((asset) => asset.id.toLowerCase() === String(assetId).toLowerCase());

export const KIND = { claim: 1, out: 2, in: 3, withdraw: 4, transfer: 5, addPeer: 6, forward: 7, link: 8 };

export const OP_TYPES = {
  Op: [
    { name: "id", type: "bytes32" },
    { name: "kind", type: "uint8" },
    { name: "account", type: "address" },
    { name: "asset", type: "bytes32" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "peerChainId", type: "uint256" },
    { name: "peerAccount", type: "address" },
    { name: "recipient", type: "address" },
  ],
};
export const eip712Domain = (chainId, bridge) => ({ name: "Arithmos Testnet Ledger Bridge", version: "1", chainId, verifyingContract: bridge });
