// Bundles the ML-DSA modules for the pages (committed):
//   web/ml-dsa.js     the ML-DSA-87 credential module (global ArithmosMlDsa), for the main bridge page
//   web/ml-dsa-65.js  the same module plus the ML-DSA-65 key derived from it (global ArithmosMlDsa65),
//                     for the BNB Smart Chain testnet page, where ML-DSA-65 signatures are verified on-chain
import { build } from "esbuild";
const common = { bundle: true, format: "iife", platform: "browser", target: "es2020", minify: true, legalComments: "eof" };
await build({ ...common, entryPoints: ["lib-ml-dsa-credential.mjs"], globalName: "ArithmosMlDsa", outfile: "web/ml-dsa.js" });
await build({ ...common, entryPoints: ["lib-ml-dsa-65.mjs"], globalName: "ArithmosMlDsa65", outfile: "web/ml-dsa-65.js" });
console.log("Built web/ml-dsa.js and web/ml-dsa-65.js");
