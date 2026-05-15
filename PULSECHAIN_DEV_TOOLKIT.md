# A PulseChain Deploy Toolkit — Lessons + Code from One Painful Day

This is a write-up of the verification scripts, RPC patterns, and deploy gotchas we hit while shipping **Darker Matter** on PulseChain. Everything below is in this public repo; the scripts are generic enough to copy into any PulseChain project with minor edits. License is MIT — fork freely, send a PR if you sharpen something.

If you've ever:

- Watched `forge script ... --broadcast` finish "successfully" but had `addresses.json` end up pointing at contracts that don't exist
- Wondered why your final season-round can never be drawn for a jackpot
- Had your keeper silently fail because a single RPC went down
- Burned an hour because the public PulseChain RPC happened to be slow that minute
- Hit a `convert()` revert because your LP only seeded a 2-hop pair when the converter expected 3-hop

…this is for you.

---

## 1. The `_persistAddresses` predicted-vs-real trap

**Symptom:** `forge script DeployFresh.s.sol --broadcast` exits with `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL`, but every contract address in `addresses.json` returns `0x` on `cast code`. The FE breaks, the keeper breaks, the verification script breaks.

**Why:** When forge's broadcast hits a transient error mid-flight (we saw this with Cloudflare 521s during a multi-RPC outage), forge replays the simulation locally to recover. The replay increments forge's internal CREATE-nonce counter past the on-chain reality, so any `vm.writeJson(addr, ...)` calls in the script write *the simulated address*, not *the actually-deployed address*.

**Fix:** A tiny Node script that reads the real addresses out of `broadcast/<script>.s.sol/<chainId>/run-latest.json` (which is the source of truth — contains the actual tx hashes and CREATE receipts) and writes them back over `addresses.json`. Idempotent — no-op when they already match.

Code: [`scripts/sync-broadcast-addresses.mjs`](scripts/sync-broadcast-addresses.mjs)

Wire it into your `run-deploy.sh` immediately after `forge script ...` and before any verification step. Once chained, this bug becomes impossible to ship.

---

## 2. The full post-deploy verification gate

**Symptom:** Deploy completes but downstream breaks for non-obvious reasons (LP pair pointing at the OLD token, tax exemption missing on the new converter, final-round drawing impossible because `absoluteRound()` is capped at `TOTAL_ROUNDS`, …).

**Fix:** Four read-only Node scripts that run as a gate after every deploy. Each exits `0` on pass, `2` on fail. Wire them into `run-deploy.sh` as the line between "forge finished" and "ready for QA / production."

| Script | What it checks |
|---|---|
| [`check-post-deploy.mjs`](scripts/check-post-deploy.mjs) | Bytecode on every address in `current.*`, on-chain parameter values vs spec (round duration, tier durations, mint splits, sell tax, win odds, payout floor), full tax-exempt matrix, cross-contract wiring, LP pair sanity, final-round drawability if the season has ended |
| [`sim-jackpot-paths.mjs`](scripts/sim-jackpot-paths.mjs) | Walks every round 1..TOTAL_ROUNDS and surfaces stranded rounds (mints exist but no resolution path), silently-disenfranchised rounds (per-round canDraw false but cumulative pool produces winners), and prints fingerprints of the known bug classes |
| [`sim-stake-lifecycle.mjs`](scripts/sim-stake-lifecycle.mjs) | Weight constants on LockVault, tier-duration formula, bonus pool snapshot, user-locked-tokens projection, cross-wiring |
| [`sim-tax-flows.mjs`](scripts/sim-tax-flows.mjs) | `taxReceiver` routing target, FuelCell-NFT-based threshold, walks every branch of `_taxAmount`, AMM-pair auto-flag verification, buyback flywheel sanity (eDaiConverter DRKR balance growing) |

Run them once after every deploy and you'll catch the misconfig before it becomes a user-facing bug. We hit *every one* of these in one form or another today — the gate would have caught them all in advance.

---

## 3. PulseChain RPC fallback chain — public + private

**Symptom:** Any single RPC has a bad hour and your scripts/keeper/FE all break. We had a day where g4mm4 returned Cloudflare 521s, HairyLabs returned 520s from the Denver CF edge, publicnode was slow, official was slow, but `rpc.pulsechainstats.com` worked through the whole thing.

**Fix:** A shared `pickRpc()` helper that probes a candidate list and returns the first responsive one. Use the result of `pickRpc()` everywhere you'd normally hardcode `process.env.RPC_URL`.

Code: [`scripts/lib/rpc.mjs`](scripts/lib/rpc.mjs)

Order we settled on:

```js
export const PUBLIC_FALLBACKS = [
  'https://rpc.hairylabs.io/',           // free tier 1K/hr, fast happy path
  'https://rpc-pulsechain.g4mm4.io',
  'https://pulsechain-rpc.publicnode.com',
  'https://rpc.pulsechainstats.com',     // saved our ass during the outage
  'https://rpc.ankr.com/pulsechain',
  'https://rpc.pulsechain.com',
]
```

`probeRpc()` does a 5-second `eth_blockNumber` against each candidate, picks the first that responds with a numeric result. `pickRpc()` falls forward through the list and emits a `WARNING:` line on every fallback so you can tell when an upstream is degraded.

Same idea applies to the frontend — wagmi's `fallback([http(...), ...])` transport in your Web3Provider is the FE equivalent.

---

## 4. Self-hosted keeper > GitHub Actions cron

**Symptom:** GitHub Actions cron has a hard 5-minute floor (`*/1 * * * *` actually fires every ~5 min). With compressed-beta rounds (we ran 3-10 min rounds), a 5-minute miss means a draw can be a full round late.

**Fix:** Drop the keeper on a small DigitalOcean droplet (or any cheap VPS) with a 1-minute cron and `flock` to prevent overlapping runs:

```bash
* * * * * flock -n /tmp/keeper.lock /root/run-keeper.sh >> /var/log/keeper.log 2>&1
```

The wrapper script:

```bash
#!/bin/bash
set -e
cd /root/<your-project>
export KEEPER_PRIVATE_KEY=...
export RPC_URL=https://rpc.hairylabs.io      # or your proxy URL
node scripts/keeper.js
```

`flock -n` exits if a previous tick is still running, so even if a keeper run takes 90 seconds, the next minute's cron just skips instead of doubling up. Combined with the RPC fallback chain above, the keeper survives multi-RPC outages without intervention.

Bonus: if HairyLabs has whitelisted your droplet's IP (worth asking — they're generous), point `RPC_URL` straight at their endpoint. Sub-300ms responses, no key.

---

## 5. The "private RPC proxy" pattern (nginx + Cloudflare edge protection)

**Symptom:** You want your FE to use a premium RPC but the API key would leak in the client bundle. Or your scripts need premium speeds but you don't want to bake keys into source.

**Fix:** A tiny nginx reverse proxy on the droplet that:
- Proxies `https://rpc.yourdomain.com/rpc` → premium RPC
- Locks down by `Origin:` header allowlist for browser callers
- Has a fall-through shared-secret `X-YourProject-Key:` header for server-side scripts
- Returns 403 with a JSON error to anyone else

Config sketch:

```nginx
map $http_origin $origin_ok {
    default                                            "";
    "https://yourdomain.io"                            "1";
    "https://www.yourdomain.io"                        "1";
    "~^https://yourapp-[a-z0-9-]+\.vercel\.app$"       "1";
}
map $http_x_yourproject_key $key_ok {
    default              "";
    "REAL_SECRET_HERE"   "1";
}
map "$origin_ok$key_ok" $allow {
    default      "0";
    "~1"         "1";
}
server {
    server_name rpc.yourdomain.com;
    location /rpc {
        if ($allow != "1") {
            return 403 "{\"error\":\"forbidden\"}";
        }
        proxy_pass https://premium.rpc.example/;
        # CORS for browsers in the allowlist:
        add_header Access-Control-Allow-Origin $http_origin always;
        add_header Vary "Origin" always;
        if ($request_method = OPTIONS) { return 204; }
    }
    listen 443 ssl;
    # Let's Encrypt cert here
}
```

Bots get 403. Real users on your domain pass via Origin. Your own scripts pass via the secret header. The premium RPC's API key never leaves the server.

(One nginx detail: the long regex patterns require `map_hash_bucket_size 128;` in the `http {}` block — the default 64 truncates and the config fails to load with a confusing `could not build map_hash` error.)

---

## 6. Common contract bug fingerprints we've hit

Catch these in code review or in your verification scripts:

**Final round of a season is never drawable.** If your `currentRound()` clamps at `TOTAL_ROUNDS` AND your `isDrawingOpenForRound(N)` requires `currentRound > N`, then `isDrawingOpenForRound(TOTAL_ROUNDS)` is mathematically false forever. Every NFT minted in the final round of every season is permanently stranded. Fix: drop the clamp on the internal counter even though the user-facing counter still clamps.

**Per-round winner eligibility ≠ owner intent.** Owners often want "all NFTs eligible until a draw happens, accumulating across rounds." If your contract uses `mintsByRound[N] / WIN_ODDS` for the per-round winner count, low-volume rounds will produce 0 winners and silently disenfranchise. Use a cumulative-unresolved pool with a `drawRoundByMintRound[mintCohort] → resolvedByDrawRound` mapping.

**LockVault permanently bricks NFTs when their round doesn't resolve.** If `LockVault.lockNfTs()` requires `JACKPOT.rootByRound(mintRound) != 0`, then any round that fails to draw — keeper down, contract revert, RPC outage during draw window — bricks every NFT minted in it. Add an `owner forceCloseRound(N)` or `closeUnresolvedRound(N)` after a timeout window so failed draws don't strand NFTs forever.

**Converter swap path hardcoded to a pair that doesn't exist.** If your `eDaiConverter.convert()` calls `router.getAmountsOut(amt, [DRKR, WPLS, eDAI])` but you only seeded a direct `DRKR/eDAI` pair, `getAmountsOut` reverts on the missing WPLS leg. Either seed both pairs in your deploy script, or set the converter path to 2-hop `[DRKR, eDAI]` directly.

**Faucet cooldown not aligned with round duration.** A 1-hour cooldown is fine on mainnet (24-hour rounds). On compressed beta with 10-minute rounds, a 1-hour cooldown means one drip per ~6 rounds — useless for QA. Bake a cooldown-override into your faucet-cooldown script and run it as part of the compressed-beta deploy chain.

**Tax-exempt the LP pair by mistake.** The DRKR/eDai pair should be marked as an AMM pair on the token (so sells route tax to the converter), but should NOT be tax-exempt. The two registry maps are different and easy to confuse. Have your post-deploy gate explicitly assert `isTaxExempt(pair) == false`.

---

## 7. Operational gotchas

**Gas spikes from a single user are real.** PulseChain blocks are 45M gas and EIP-1559 ratchets base fee 12.5% per >50%-full block. If your contract has a 200k gas/NFT mint and a user batches 200 NFTs in one tx, that's 40M = ~89% block fill. Five back-to-back batches push base fee 1.6×. It's not the chain being "shit" — it's a low-throughput L1 doing exactly what the EIP-1559 algorithm says when one user dominates demand. Counter: smaller batches (we dropped UI cap from 200 to 100) and pacing between mass mints.

**Cloudflare geo-routing can pin you to a broken edge.** We had a day where every request from a Denver-area ISP got CF-RAY `...-DEN` and the DEN→origin path for HairyLabs was returning 520, while requests from any other region worked. There's nothing client-side you can do — wait for CF to retire the broken edge, route via a VPN, or fall back to a different RPC. The fallback chain matters.

**forge `--slow` is the right default.** Without it, forge fires all your deploy txs in parallel with bumping nonces. PulseChain RPCs apply per-IP rate limits + mempool backpressure, and ~30% of the txs silently disappear. With `--slow`, forge waits for each receipt before sending the next. Slower wall-clock, but actually completes.

**Always include `--legacy` on PulseChain.** PulseChain charges EIP-1559 base fees but also accepts legacy gas-price-only txs. `--legacy` keeps forge from over-quoting maxPriorityFee.

---

## 8. The scripts as a reusable toolkit

Everything in [`scripts/`](scripts/) is ESM Node + viem, no project-specific imports beyond `lib/rpc.mjs` and a reads-from-`../addresses.json` convention.

To adapt to a different project:

1. Copy `scripts/lib/rpc.mjs` (no edits needed)
2. Copy whichever check/sim scripts apply
3. Replace `JackpotDarker / LockVault / Treasury / Darker` ABIs with your project's
4. Adjust the constants table (mint splits, tier durations, etc.) in each check
5. Wire into your `run-deploy.sh`

The pattern more than the code: **read-only, exits 0/2, runs in seconds, fails loud.** Every PulseChain project should have a version of these. Forking ours saves you maybe a half-day; rolling your own with the same shape saves you a debugging week.

---

## Find it / contribute

- **Repo:** https://github.com/AGOGMax/pulsechain-deploy-toolkit
- **License:** MIT (this doc + the scripts)
- **Issues / PRs welcome** if you find bugs or want to add fingerprints we missed

If you build something useful on top of this, drop me a link — I'll add it here.

---

*Written 2026-05-15 after one of those days. Hopefully it saves you one of yours.*
