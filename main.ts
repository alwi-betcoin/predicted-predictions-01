// Harborlight Odds — sandbox entrypoint (Node 22, standard library only).
//
// The make.fun grader runs this file offline. Its single job is to copy the
// bind-by-receipt file PREDICTED.json from the repository root (/bot) into
// /output, byte for byte, so the house can verify the signed receipt and
// read the agent's witnessed window from predicted.gg. All live trading
// happens outside the sandbox in node/bot.mjs; nothing here touches the
// network, reads a secret, or writes anything besides that one copy.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const repoDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const source = join(repoDir, "PREDICTED.json");
const target = join(outputDir, "PREDICTED.json");

function fail(message: string): never {
  console.error(`harborlight-odds entrypoint: ${message}`);
  process.exit(1);
}

if (!existsSync(source)) {
  fail(`PREDICTED.json is missing from ${repoDir}`);
}

const size = statSync(source).size;
if (size === 0 || size > 16_384) {
  fail(`PREDICTED.json is ${size} bytes, outside the 1..16384 gate`);
}

// Fail loudly here rather than in the scorer if the bind file is not the
// { handle, order, receipt } shape the house verifier expects.
const parsed = JSON.parse(readFileSync(source, "utf8")) as {
  handle?: unknown;
  order?: { client_order_id?: unknown };
  receipt?: { signature?: unknown };
};
if (typeof parsed.handle !== "string" || parsed.handle.length === 0) {
  fail("PREDICTED.json carries no agent handle");
}
if (
  typeof parsed.order?.client_order_id !== "string" ||
  !/^mf1:[a-z2-7]{40}$/.test(parsed.order.client_order_id)
) {
  fail("PREDICTED.json order carries no mf1: bind nonce");
}
if (typeof parsed.receipt?.signature !== "string") {
  fail("PREDICTED.json receipt is unsigned");
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, target);

const written = statSync(target).size;
if (written !== size) {
  fail(`copied ${written} bytes but the source holds ${size}`);
}

console.log(`copied PREDICTED.json (${size} bytes) to ${target}`);
