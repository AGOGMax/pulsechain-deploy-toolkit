/**
 * Shared RPC fallback chain for all Node scripts.
 *
 * Probe each candidate with a 5s eth_blockNumber call and use the first
 * responsive one.
 *
 * Order:
 *   1. explicit RPC_URL env (full override)
 *   2. HairyLabs primary (if HAIRYLABS_API_KEY env is set) — recommended
 *      "normal plus fallover" pattern per their 2026-05-15 guidance
 *   3. Public PulseChain RPCs in fallback order: g4mm4 → publicnode →
 *      pulsechainstats → ankr → official
 *
 * Usage:
 *
 *   import { pickRpc } from './lib/rpc.mjs'
 *   const { url: RPC_URL } = await pickRpc()
 *   const client = createPublicClient({ ..., transport: http(RPC_URL) })
 */

export const PUBLIC_FALLBACKS = [
  'https://rpc.hairylabs.io/',           // HairyLabs direct, free-tier 1K/hr cap (per their 2026-05-15 guidance)
  'https://rpc-pulsechain.g4mm4.io',
  'https://pulsechain-rpc.publicnode.com',
  'https://rpc.pulsechainstats.com',     // added 2026-05-15 after a multi-RPC outage day
  'https://rpc.ankr.com/pulsechain',
  'https://rpc.pulsechain.com',
]

/**
 * Builds the candidate list. Order:
 *   1. explicit RPC_URL env (full override, no fallback)
 *   2. rpc.agproject.io/rpc — our nginx proxy on the DO droplet
 *      (164.92.111.213, whitelisted by HairyLabs). No key needed
 *      client-side; the droplet attaches the upstream key in nginx.
 *      Best path for clients behind a broken CF edge (e.g. Denver).
 *   3. HairyLabs direct (if HAIRYLABS_API_KEY env is set) — for callers
 *      whose own IP can reach HairyLabs cleanly through CF.
 *   4. PUBLIC_FALLBACKS — last resort, public chain only.
 */
export function rpcCandidates() {
  if (process.env.RPC_URL) return [process.env.RPC_URL]

  const candidates = ['https://rpc.agproject.io/rpc']
  if (process.env.HAIRYLABS_API_KEY) {
    candidates.push(`https://rpc.hairylabs.io/${process.env.HAIRYLABS_API_KEY}`)
  }
  candidates.push(...PUBLIC_FALLBACKS)
  return candidates
}

// Every call to rpc.agproject.io/rpc is locked down via Origin header
// (browser) or this ops-secret header (server). Set RPC_AGPROJECT_KEY in
// env on the keeper droplet + GH Actions secrets + local dev to use the
// proxy from non-browser contexts.
function authHeaders(url) {
  if (url.includes('rpc.agproject.io') && process.env.RPC_AGPROJECT_KEY) {
    return { 'X-AGProject-RPC-Key': process.env.RPC_AGPROJECT_KEY }
  }
  return {}
}

export async function probeRpc(url, timeoutMs = 5000) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(url) },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const json = await res.json()
    return typeof json?.result === 'string'
  } catch {
    return false
  }
}

/**
 * Pick the first responsive RPC from the candidate chain.
 * Returns { url, fallback, dead }:
 *   - fallback: true when we picked something other than the first candidate
 *   - dead:     true when every candidate failed; url falls back to first
 *               so viem produces real error messages instead of swallowing
 *               the failure silently
 *
 * Pass { silent: true } to suppress the WARNING log line — useful when the
 * caller wants to format the warning itself.
 */
export async function pickRpc({ silent = false } = {}) {
  const candidates = rpcCandidates()
  for (const url of candidates) {
    if (await probeRpc(url)) {
      const fallback = url !== candidates[0]
      if (fallback && !silent) {
        console.log(
          `WARNING: primary RPC (${candidates[0]}) unreachable, fell back to ${url}`
        )
      }
      return { url, fallback, dead: false }
    }
  }
  if (!silent) {
    console.log('WARNING: every RPC candidate failed the health probe — output below will be all-error.')
  }
  return { url: candidates[0], fallback: false, dead: true }
}
