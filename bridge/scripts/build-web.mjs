// Bundles the ML-DSA module for the page (committed): web/ml-dsa-65.js, the ML-DSA-87 credential module plus the
// ML-DSA-65 key derived from it (global ArithmosMlDsa65), which BNB Smart Chain testnet verifies on-chain.
import { build } from "esbuild";
const common = { bundle: true, format: "iife", platform: "browser", target: "es2020", minify: true, legalComments: "eof" };
await build({ ...common, entryPoints: ["lib-ml-dsa-65.mjs"], globalName: "ArithmosMlDsa65", outfile: "web/ml-dsa-65.js" });
console.log("Built web/ml-dsa-65.js");
