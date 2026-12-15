import { createHash } from "node:crypto";

export function probabilityAllows(identity: readonly string[], probability: number) {
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    return false;
  }
  if (probability === 0 || probability === 1) {
    return probability === 1;
  }

  const digest = createHash("sha256").update(JSON.stringify(identity)).digest();
  const sample = digest.readUInt32BE(0) / 2 ** 32;

  return sample < probability;
}
