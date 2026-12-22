// Attestor and relayer keys live on the service volume. They are created on first start with
// owner-only access and never leave the volume; only addresses are logged or served.
import { mkdir, readFile, writeFile, stat, chmod } from "node:fs/promises";
import path from "node:path";
import { Wallet } from "ethers";

export const KEY_NAMES = ["attestor-1", "attestor-2", "attestor-3", "relayer"];

export async function loadOrCreateKeys(dataDir) {
  const dir = path.join(dataDir, "keys");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const keys = {};
  for (const name of KEY_NAMES) {
    const file = path.join(dir, `${name}.key`);
    let key;
    try {
      key = (await readFile(file, "utf8")).trim();
      const info = await stat(file);
      if ((info.mode & 0o077) !== 0) await chmod(file, 0o600);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      key = Wallet.createRandom().privateKey;
      await writeFile(file, `${key}\n`, { mode: 0o600, flag: "wx" });
      console.log(`[bridge] created ${name} key`);
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${name} key file has an invalid format.`);
    keys[name] = new Wallet(key);
  }
  return { attestors: [keys["attestor-1"], keys["attestor-2"], keys["attestor-3"]], relayer: keys.relayer };
}
