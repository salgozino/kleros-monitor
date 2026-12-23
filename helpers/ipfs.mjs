// Shared IPFS fetch helper — fetchIpfs with gateway fallback.
// Gateway order preserved from dossier-builder.mjs.

import { writeFileSync } from "node:fs";
import { IPFS_GATEWAYS } from "../config.mjs";

/** CID plus the path inside it, from any IPFS URI or gateway URL; null when there is none. */
export function ipfsPath(uri) {
  const m = String(uri || "").match(/(?:^|\/)((?:Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z0-9]{20,})(?:\/[^?#]+)?)/);
  // Dot segments would escape the CID when the gateway URL is resolved.
  return m && !/\/(\.|%2e){1,2}(\/|$)/i.test(m[1]) ? m[1].trim() : null;
}

export async function fetchIpfs(cid, destPath) {
  for (const gw of IPFS_GATEWAYS) {
    try {
      const res = await fetch(gw + cid, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(destPath, buf);
      return buf.length;
    } catch { /* next gateway */ }
  }
  return 0;
}
