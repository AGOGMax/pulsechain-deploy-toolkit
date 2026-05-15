# PulseChain Deploy Toolkit

Read-only verification scripts + lessons from shipping real dApps on PulseChain. Catches the deploy and contract-mechanic bugs that bit us so they don't bite you.

**Live use:** Powers the post-deploy verification chain for [Darker Matter](https://agproject.io) on PulseChain mainnet. Every redeploy runs these scripts as a gate before users see the new contracts.

**Author:** [@AGOGMax](https://github.com/AGOGMax) (lead on [Darker Matter](https://agproject.io)) — extracted from one long debugging session, MIT-licensed.

---

## What's in here

| File | Read-only? | Purpose |
|---|---|---|
| [`scripts/sync-broadcast-addresses.mjs`](scripts/sync-broadcast-addresses.mjs) | Writes `addresses.json` | Reconciles `addresses.json` with the actual forge broadcast log. Defeats the `_persistAddresses` predicted-vs-real bug. |
| [`scripts/check-post-deploy.mjs`](scripts/check-post-deploy.mjs) | ✅ pure read | Bytecode + on-chain params + tax exemptions + cross-contract wiring + LP pair + final-round drawability. Hard gate. |
| [`scripts/sim-jackpot-paths.mjs`](scripts/sim-jackpot-paths.mjs) | ✅ pure read | Walks every round and surfaces stranded / silently-disenfranchised rounds. |
| [`scripts/sim-stake-lifecycle.mjs`](scripts/sim-stake-lifecycle.mjs) | ✅ pure read | Weight constants, tier-duration formulas, bonus pool snapshot, locked-token projection, cross-wiring. |
| [`scripts/sim-tax-flows.mjs`](scripts/sim-tax-flows.mjs) | ✅ pure read | Sell tax routing, FuelCell-NFT threshold, all 6 branches of `_taxAmount`, AMM auto-flag, buyback flywheel sanity. |
| [`scripts/lib/rpc.mjs`](scripts/lib/rpc.mjs) | ✅ pure read | Shared RPC fallback chain with live-probe + auto-failover. |

Plus the [`PULSECHAIN_DEV_TOOLKIT.md`](PULSECHAIN_DEV_TOOLKIT.md) write-up explaining the bugs each script catches and the operational gotchas we hit.

---

## Quick start

```bash
git clone https://github.com/AGOGMax/pulsechain-deploy-toolkit.git
cd pulsechain-deploy-toolkit
npm install
```

These scripts expect an `addresses.json` at the repo root with the shape used by [Darker Matter](https://github.com/AGOGMax/Dark-2.0/blob/main/addresses.json) — adapt the keys to your project. The minimum schema:

```json
{
  "current": {
    "Darker":             "0x...",
    "FuelCellV2":         "0x...",
    "RoundController":    "0x...",
    "Treasury":           "0x...",
    "Jackpot":            "0x...",
    "LockVault":          "0x...",
    "LaunchControl":      "0x...",
    "Faucet":             "0x...",
    "eDaiConverter":      "0x...",
    "SacrificeVault":     "0x...",
    "BonusTreasury":      "0x...",
    "ThirtyThreeDayBonus":"0x...",
    "PulseXPair":         "0x...",
    "PulseXPair_WPLS":    "0x...",
    "LpFeeHarvester":     "0x0000000000000000000000000000000000000000",
    "TeamFeeSplitter":    "0x0000000000000000000000000000000000000000"
  },
  "wallets": {
    "deployer":    "0x...",
    "user":        "0x...",
    "bonusTreasury":"0x..."
  },
  "external": {
    "eDai":         "0xefD766cCb38EaF1dfd701853BFCe31359239F305",
    "pulseXRouter": "0x98bf93ebf5c380C0e6Ae8e192A7e2AE08edAcc02",
    "wpls":         "0xA1077a294dDE1B09bB078844df40758a5D0f9a27"
  },
  "infra": {
    "Multicall3": "0xcA11bde05977b3631167028862bE2a173976CA11"
  }
}
```

Then run any script:

```bash
node scripts/check-post-deploy.mjs        # hard gate, exits 2 on any failure
node scripts/sim-jackpot-paths.mjs        # per-round table + bug fingerprints
node scripts/sim-stake-lifecycle.mjs      # weight + bonus snapshot + user projection
node scripts/sim-tax-flows.mjs            # tax routing branch walk
```

Each script exits `0` on pass, `2` on any failure. Wire them into your `run-deploy.sh` as the line between "forge finished" and "ready for QA":

```bash
forge script script/DeployFresh.s.sol --rpc-url $RPC_URL --broadcast --slow --legacy
node scripts/sync-broadcast-addresses.mjs    # defeat the predicted-vs-real bug
node scripts/check-post-deploy.mjs            # HARD GATE
node scripts/sim-jackpot-paths.mjs            # soft warn
node scripts/sim-stake-lifecycle.mjs          # HARD GATE
node scripts/sim-tax-flows.mjs                # HARD GATE
```

---

## Why these scripts exist

Read [`PULSECHAIN_DEV_TOOLKIT.md`](PULSECHAIN_DEV_TOOLKIT.md) for the full story. Short version: each one closes a real bug class we hit during deploys + iterations on Darker Matter:

1. **`_persistAddresses` predicted-vs-real** — forge writes simulated addresses to `addresses.json` when a broadcast retries.
2. **Stranded final-round mints** — `absoluteRound() <= TOTAL_ROUNDS` clamp makes the final round of every season permanently undrawable.
3. **Per-round vs cumulative pool** — winner pool calculated as `mintsByRound[N] / WIN_ODDS` silently disenfranchises low-volume rounds.
4. **LockVault NFT bricking** — any round that fails to draw permanently bricks every NFT minted in it for staking purposes.
5. **Converter swap path mismatch** — deploy script wires 3-hop `DRKR → WPLS → eDAI` but seed script only creates the direct `DRKR/eDAI` pair.
6. **Multi-RPC outage day** — single-RPC deployments fail when that RPC has a bad hour. Fallback chain saves you.

---

## Adapting to your project

The pattern more than the code:

- **Read-only, exits 0/2, fails loud.**
- Pulls every config value from `addresses.json` so it follows your deploy automatically.
- Uses `viem` for all chain reads (no ethers/web3 deps).
- Each script self-documents what it checks at the top of the file.

Forking ours saves you maybe a half-day; rolling your own with the same shape saves you a debugging week.

---

## Contributing

PRs welcome. If you hit a new contract-mechanic bug on PulseChain, drop a fingerprint check in the relevant `sim-*.mjs` and a paragraph in the write-up explaining it — that's how this list grows useful for everyone.

## License

MIT. Use it however you want. Attribution appreciated but not required.
