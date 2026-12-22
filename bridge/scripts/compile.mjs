// Compiles the bridge contracts into artifacts/contracts.json (committed, so the service and the
// deploy script need no compiler). Run after any contract change: npm run build
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = ["TestnetLedgerHub.sol", "TestnetLedgerSpoke.sol", "PqLedgerSpoke.sol", "BridgedToken.sol", "ReserveToken.sol"];
const input = {
  language: "Solidity",
  sources: Object.fromEntries(files.map((file) => [`contracts/${file}`, { content: readFileSync(path.join(root, "contracts", file), "utf8") }])),
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "london",
    metadata: { bytecodeHash: "none", appendCBOR: false },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
  },
};
const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = (output.errors || []).filter((entry) => entry.severity === "error");
if (errors.length) {
  console.error(errors.map((entry) => entry.formattedMessage).join("\n"));
  process.exit(1);
}
const artifacts = { compiler: solc.version(), contracts: {} };
for (const entries of Object.values(output.contracts)) {
  for (const [name, value] of Object.entries(entries)) {
    artifacts.contracts[name] = { abi: value.abi, bytecode: `0x${value.evm.bytecode.object}` };
  }
}
writeFileSync(path.join(root, "artifacts", "contracts.json"), `${JSON.stringify(artifacts, null, 1)}\n`);
console.log(`Compiled ${Object.keys(artifacts.contracts).join(", ")} with solc ${artifacts.compiler}`);
