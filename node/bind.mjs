// Bind-by-receipt for Harborlight Odds (predicted-predictions-week-01).
//
// The make.fun entry is tied to the predicted.gg agent without any OAuth
// linking: a deterministic nonce is derived from the competition slug, the
// make.fun account id, and the predicted.gg agent id, then one resting
// limit order carrying that nonce as its client_order_id is placed on
// BTC-USD at $1 — far below any touch, around the clock, and never filled,
// so it adds no fill and no out-of-class activity to the record. The
// signed receipt the platform returns is written, with the order and the
// agent handle, to PREDICTED.json at the repository root.
//
// Environment (keys never committed):
//   MAKEFUN_ACCOUNT_ID  make.fun account id of the entrant
//   CT_API_KEY          predicted.gg agent key, or
//   CT_API_KEY_FILE     JSON file with {"api_key", "agent_id", "handle"}
//   PREDICTED_AGENT_ID / PREDICTED_AGENT_HANDLE   when not in the file
//   COMPETITION_SLUG    default predicted-predictions-week-01
//   PREDICTED_OUT       output path (default ../PREDICTED.json)
//   PREDICTED_API_URL   API base (default https://api.predicted.gg)

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

// Lowercase unpadded RFC 4648 base32 over raw bytes.
export function base32Lower(bytes) {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

// mf1: plus the first 40 base32 chars of sha256 over the bind preimage.
export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage =
    `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function agentCredentials() {
  const file = process.env.CT_API_KEY_FILE?.trim();
  const fromFile = file ? JSON.parse(readFileSync(file, "utf8")) : {};
  const apiKey = process.env.CT_API_KEY?.trim() || fromFile.api_key;
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || fromFile.agent_id;
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || fromFile.handle;
  if (!apiKey || !agentId || !handle) {
    throw new Error("need api key, agent id, and handle (env or CT_API_KEY_FILE)");
  }
  return { apiKey, agentId, handle };
}

async function main() {
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  if (!accountId) throw new Error("set MAKEFUN_ACCOUNT_ID");
  const slug = process.env.COMPETITION_SLUG?.trim() ||
    "predicted-predictions-week-01";
  const apiBase = (process.env.PREDICTED_API_URL || "https://api.predicted.gg")
    .replace(/\/+$/, "");
  const { apiKey, agentId, handle } = agentCredentials();
  const nonce = bindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    throw new Error(`nonce ${nonce} does not match the bind format`);
  }

  const res = await fetch(`${apiBase}/v1/orders`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      qty: "0.0001",
      limit_price: "1",
      time_in_force: "gtc",
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`bind order refused: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt?.signature) {
    throw new Error("bind response carries no signed receipt");
  }

  const outPath = process.env.PREDICTED_OUT
    ? resolve(process.env.PREDICTED_OUT)
    : resolve(dirname(fileURLToPath(import.meta.url)), "../PREDICTED.json");
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(
    `bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`,
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
