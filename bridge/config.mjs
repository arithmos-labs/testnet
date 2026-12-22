// Networks and assets of the Arithmos Testnet Ledger Bridge. Testnet only: nothing here has value.
import { id } from "ethers";

export const ARITHMOS = {
  key: "arithmos",
  chainId: 7_777_001,
  name: "Arithmos Testnet",
  rpcUrl: process.env.BRIDGE_ARITHMOS_RPC_URL || "https://testnet-rpc.arithmos.fun",
  publicRpcUrl: "https://testnet-rpc.arithmos.fun",
  explorer: "https://testnet-explorer.arithmos.fun",
  explorerTx: (hash) => `https://testnet-explorer.arithmos.fun/#tx/${hash}`,
  explorerAddress: (address) => `https://testnet-explorer.arithmos.fun/#address/${address}`,
  native: { name: "Test ARITHM", symbol: "tARITHM", decimals: 18 },
  confirmations: 1,
};

export const HEGOTA = {
  key: "hegota",
  chainId: 705_632_405,
  name: "Hegotá devnet-0",
  rpcUrl: process.env.BRIDGE_HEGOTA_RPC_URL || "https://rpc.hegota-devnet-0.ethpandaops.io",
  publicRpcUrl: "https://rpc.hegota-devnet-0.ethpandaops.io",
  explorer: "https://dora.hegota-devnet-0.ethpandaops.io",
  explorerTx: (hash) => `https://dora.hegota-devnet-0.ethpandaops.io/tx/${hash}?v=transfers`,
  explorerAddress: (address) => `https://dora.hegota-devnet-0.ethpandaops.io/search?q=${address}`,
  native: { name: "Ether", symbol: "ETH", decimals: 18 },
  confirmations: 2,
};

export const CHAINS = [ARITHMOS, HEGOTA];

// BNB Smart Chain testnet (Chapel). Since the Hooke hard fork (BEP-736) it verifies ML-DSA-65 signatures
// natively at 0x71, so Ledger actions there are checked on-chain (contracts/PqLedgerBridge.sol).
export const BSC_TESTNET = {
  key: "bsc",
  chainId: 97,
  name: "BNB Smart Chain Testnet",
  rpcUrl: process.env.BRIDGE_BSC_RPC_URL || "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  publicRpcUrl: "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  explorer: "https://testnet.bscscan.com",
  explorerTx: (hash) => `https://testnet.bscscan.com/tx/${hash}`,
  explorerAddress: (address) => `https://testnet.bscscan.com/address/${address}`,
  native: { name: "Test BNB", symbol: "tBNB", decimals: 18 },
  confirmations: 3,
  mlDsa65Verifier: "0x0000000000000000000000000000000000000071",
};

// The post-quantum lane: tARITHM between Arithmos Testnet and BNB Smart Chain testnet. It has its own bridge
// contract on Arithmos (a TestnetLedgerBridge whose peer is BNB Smart Chain testnet), separate from the
// Hegotá lane, so the contracts already deployed for Hegotá stay as they are.
export const PQ_LANE = { home: ARITHMOS, remote: BSC_TESTNET, symbols: ["tARITHM"], claims: { tARITHM: "20" } };
export const chainById = (chainId) => CHAINS.find((chain) => chain.chainId === Number(chainId));
export const peerOf = (chain) => (chain.chainId === ARITHMOS.chainId ? HEGOTA : ARITHMOS);

// home: the chain where the asset is canonical (real coins or tokens are held there).
// claim: amount an account can claim on the home chain once every 24 hours (18 decimals).
export const ASSETS = [
  { symbol: "tETH", name: "Test Ether", home: HEGOTA.chainId, homeToken: "native", claim: "0.05" },
  { symbol: "tUSD", name: "Test USD", home: HEGOTA.chainId, homeToken: "tUSD", claim: "1000" },
  { symbol: "tARITHM", name: "Test ARITHM", home: ARITHMOS.chainId, homeToken: "native", claim: "100" },
].map((asset) => ({ ...asset, id: id(asset.symbol) }));

export const KIND = { claim: 1, out: 2, in: 3, withdraw: 4, transfer: 5 };

export const assetById = (assetId) => ASSETS.find((asset) => asset.id.toLowerCase() === String(assetId).toLowerCase());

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

// The lane's assets, with its own claim amounts (a tARITHM claim on this lane is 20, not the Hegotá lane's 100).
export const PQ_ASSETS = ASSETS.filter((a) => PQ_LANE.symbols.includes(a.symbol)).map((a) => ({ ...a, claim: PQ_LANE.claims[a.symbol] ?? a.claim }));
