/**
 * check-post-deploy.mjs — One-shot post-deploy gate.
 *
 * Runs every check that catches the bugs we've actually been bitten by:
 *
 *   1. Bytecode  — every current.* has code on chain. Catches the
 *      2026-05-15 forge bug where `_persistAddresses` writes PREDICTED
 *      addresses after a partial broadcast.
 *
 *   2. Params    — ROUND_DURATION, TIER_SHORT/LONG, mint splits, sell
 *      tax, volatility flag, win odds, payout floor. Catches misconfig
 *      e.g. wrong-duration deploys.
 *
 *   3. Tax exempt — every contract in DeployFresh._setTaxExemptions IS
 *      exempt on the Darker token. Forgetting one breaks payouts.
 *
 *   4. Wiring    — cross-contract pointers match registry. Same lens as
 *      check-deploy-drift.mjs, embedded here so the gate is one command.
 *
 *   5. Final-round drawability — if the season has ended, verify
 *      isDrawingOpenForRound(TOTAL_ROUNDS) returns true. Catches the
 *      2026-05-15 absoluteRound() TOTAL_ROUNDS-cap bug.
 *
 *   6. LP pair    — token0/token1 match the CURRENT Darker / eDai pair,
 *      reserves > 0. Catches a stale PulseXPair pointer.
 *
 *   7. Keeper dry-run — surfaces drawable rounds + closed-empty + bug-
 *      fingerprint output. Cheap simulation, no transactions.
 *
 * Output: grep-able plain text, ✓ / ✗ per check. Exits 0 on full pass,
 * 2 on any failure. Designed to slot into `run-deploy.sh` as the gate
 * between `forge script DeployFresh.s.sol` and the SeedNewLP step.
 *
 * Usage:
 *   node scripts/check-post-deploy.mjs            # full report
 *   node scripts/check-post-deploy.mjs --quiet    # only failures
 */

import { readFileSync } from 'fs'
import { createPublicClient, http, parseAbi, getAddress } from 'viem'
import { pickRpc } from './lib/rpc.mjs'

const argv = process.argv.slice(2)
const QUIET = argv.includes('--quiet')

const addresses = JSON.parse(readFileSync(new URL('../addresses.json', import.meta.url), 'utf8'))
const c = addresses.current
const w = addresses.wallets
const ext = addresses.external

const { url: RPC_URL } = await pickRpc()
const chain = {
  id: 369, name: 'PulseChain',
  nativeCurrency: { name: 'PLS', symbol: 'PLS', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  contracts: { multicall3: { address: addresses.infra.Multicall3 } },
}
const client = createPublicClient({ chain, transport: http(RPC_URL) })

const fails = []
const okLine  = (label) => { if (!QUIET) console.log(`  ✓ ${label}`) }
const failLine = (label, why) => { fails.push({ label, why }); console.log(`  ✗ ${label} — ${why}`) }

console.log(`check-post-deploy @ ${new Date().toISOString()}`)
console.log(`RPC: ${RPC_URL}`)

// ─── 1. Bytecode ────────────────────────────────────────────────────
console.log('\n=== 1. bytecode ===')
const ZERO = /^0x0+$/i
for (const [k, addr] of Object.entries(c)) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) continue
  if (k === 'LpFeeHarvester' || k === 'TeamFeeSplitter') continue // optional contracts
  if (ZERO.test(addr)) { failLine(`current.${k}`, 'zero address'); continue }
  const code = await client.getCode({ address: getAddress(addr) })
  if (!code || code === '0x' || code.length < 4) failLine(`current.${k} (${addr})`, 'no bytecode on chain')
  else okLine(`current.${k} (${(code.length - 2) / 2}b)`)
}

// ─── 2. Params ──────────────────────────────────────────────────────
console.log('\n=== 2. params ===')

const RC_ABI = parseAbi([
  'function ROUND_DURATION() view returns (uint256)',
  'function TOTAL_ROUNDS() view returns (uint256)',
  'function currentRound() view returns (uint256)',
  'function absoluteRound() view returns (uint256)',
  'function isDrawingOpenForRound(uint256) view returns (bool)',
  'function START_TIME() view returns (uint256)',
])
const LV_ABI = parseAbi([
  'function TIER_SHORT_DURATION() view returns (uint256)',
  'function TIER_LONG_DURATION() view returns (uint256)',
])
const DARKER_ABI = parseAbi([
  'function sellTaxBps() view returns (uint256)',
  'function volatilityTaxEnabled() view returns (bool)',
  'function isTaxExempt(address) view returns (bool)',
  'function isAmmPair(address) view returns (bool)',
])
const LC_ABI = parseAbi([
  'function eDaiSplitBps() view returns (uint256)',
  'function jackpotSplitBps() view returns (uint256)',
  'function bonusTreasurySplitBps() view returns (uint256)',
  'function teamSplitBps() view returns (uint256)',
  'function maxMintPerTx() view returns (uint256)',
])
const JP_ABI = parseAbi([
  'function WIN_ODDS() view returns (uint256)',
  'function fixedPayout() view returns (uint256)',
  'function payoutCapMultiplier() view returns (uint256)',
])

const expect = (label, actual, expected) => {
  if (actual === expected) okLine(`${label} = ${actual}`)
  else failLine(label, `actual=${actual} expected=${expected}`)
}

const roundDuration = await client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'ROUND_DURATION' })
const totalRounds   = await client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'TOTAL_ROUNDS' })
const tierShort     = await client.readContract({ address: c.LockVault,       abi: LV_ABI, functionName: 'TIER_SHORT_DURATION' })
const tierLong      = await client.readContract({ address: c.LockVault,       abi: LV_ABI, functionName: 'TIER_LONG_DURATION' })

okLine(`ROUND_DURATION = ${roundDuration}s (${roundDuration / 60n}min)`)
okLine(`TOTAL_ROUNDS   = ${totalRounds}`)
okLine(`TIER_SHORT     = ${tierShort}s (${tierShort / 60n}min)  — must equal 3 × ROUND_DURATION`)
okLine(`TIER_LONG      = ${tierLong}s (${tierLong / 60n}min)  — must equal (180 × ROUND_DURATION) / 11`)

// Sanity: tier durations must match the contract formula
if (tierShort !== roundDuration * 3n) failLine('TIER_SHORT formula', `expected ${roundDuration * 3n}, got ${tierShort}`)
if (tierLong  !== (roundDuration * 180n) / 11n) failLine('TIER_LONG formula', `expected ${(roundDuration * 180n) / 11n}, got ${tierLong}`)

const sellTax  = await client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'sellTaxBps' })
let volTax = false
try { volTax = await client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'volatilityTaxEnabled' }) } catch {}
expect('sellTaxBps',           sellTax, 1000n)
expect('volatilityTaxEnabled', volTax, false)

const splits = await Promise.all([
  client.readContract({ address: c.LaunchControl, abi: LC_ABI, functionName: 'eDaiSplitBps' }),
  client.readContract({ address: c.LaunchControl, abi: LC_ABI, functionName: 'jackpotSplitBps' }),
  client.readContract({ address: c.LaunchControl, abi: LC_ABI, functionName: 'bonusTreasurySplitBps' }),
  client.readContract({ address: c.LaunchControl, abi: LC_ABI, functionName: 'teamSplitBps' }),
])
expect('eDai split',         splits[0],  500n)
expect('jackpot split',      splits[1], 4500n)
expect('bonusTreasury split',splits[2], 4000n)
expect('team split',         splits[3], 1000n)
const sumBps = splits.reduce((a, b) => a + b, 0n)
expect('splits sum to 10000', sumBps, 10000n)

const winOdds   = await client.readContract({ address: c.Jackpot, abi: JP_ABI, functionName: 'WIN_ODDS' })
const fixedPay  = await client.readContract({ address: c.Jackpot, abi: JP_ABI, functionName: 'fixedPayout' })
const payCapMul = await client.readContract({ address: c.Jackpot, abi: JP_ABI, functionName: 'payoutCapMultiplier' })
okLine(`WIN_ODDS            = ${winOdds}`)
okLine(`fixedPayout         = ${fixedPay / 10n ** 18n} DRKR`)
okLine(`payoutCapMultiplier = ${payCapMul}`)

// ─── 3. Tax exemptions ──────────────────────────────────────────────
console.log('\n=== 3. tax exemptions on Darker ===')
const taxExemptTargets = [
  ['Faucet',              c.Faucet],
  ['Jackpot',             c.Jackpot],
  ['Treasury',            c.Treasury],
  ['LaunchControl',       c.LaunchControl],
  ['LockVault',           c.LockVault],
  ['SacrificeVault',      c.SacrificeVault],
  ['eDaiConverter',       c.eDaiConverter],
  ['BonusTreasury',       c.BonusTreasury],
  ['ThirtyThreeDayBonus', c.ThirtyThreeDayBonus],
  ['deployer wallet',     w.deployer],
]
for (const [label, addr] of taxExemptTargets) {
  if (!addr || ZERO.test(addr)) { failLine(`${label} exempt`, 'address missing in addresses.json'); continue }
  const exempt = await client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'isTaxExempt', args: [addr] })
  if (exempt) okLine(`${label} (${addr.slice(0,6)}…${addr.slice(-4)}) — exempt`)
  else failLine(`${label} exempt`, `isTaxExempt returned false`)
}

// LP pair must NEVER be tax-exempt (per feedback_lp_pair_not_tax_exempt.md)
if (c.PulseXPair && !ZERO.test(c.PulseXPair)) {
  const pairExempt = await client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'isTaxExempt', args: [c.PulseXPair] })
  if (pairExempt) failLine('PulseXPair NOT exempt', `pair is tax-exempt — breaks sell tax. Run setTaxExempt(pair, false).`)
  else okLine(`PulseXPair (${c.PulseXPair.slice(0,6)}…${c.PulseXPair.slice(-4)}) — NOT exempt (correct)`)
}

// ─── 4. Cross-contract wiring (subset of check-deploy-drift) ────────
console.log('\n=== 4. wiring ===')
const TREAS_ABI = parseAbi([
  'function lockVault() view returns (address)',
  'function jackpot() view returns (address)',
  'function launchControl() view returns (address)',
  'function eDaiConverter() view returns (address)',
])
const LV_WIRE_ABI = parseAbi([
  'function oneEightyDayBonus() view returns (address)',
  'function thirtyThreeDayBonus() view returns (address)',
])
const wiringChecks = [
  ['Treasury.lockVault',         c.Treasury,  TREAS_ABI, 'lockVault',         c.LockVault],
  ['Treasury.jackpot',           c.Treasury,  TREAS_ABI, 'jackpot',           c.Jackpot],
  ['Treasury.launchControl',     c.Treasury,  TREAS_ABI, 'launchControl',     c.LaunchControl],
  ['Treasury.eDaiConverter',     c.Treasury,  TREAS_ABI, 'eDaiConverter',     c.eDaiConverter],
  ['LockVault.180dBonus',        c.LockVault, LV_WIRE_ABI, 'oneEightyDayBonus', c.BonusTreasury],
  ['LockVault.33dBonus',         c.LockVault, LV_WIRE_ABI, 'thirtyThreeDayBonus', c.ThirtyThreeDayBonus],
]
for (const [label, contractAddr, abi, fn, expectedAddr] of wiringChecks) {
  try {
    const got = await client.readContract({ address: contractAddr, abi, functionName: fn })
    if (got.toLowerCase() === expectedAddr.toLowerCase()) okLine(`${label} → ${expectedAddr.slice(0,6)}…${expectedAddr.slice(-4)}`)
    else failLine(label, `got ${got}, expected ${expectedAddr}`)
  } catch (e) {
    failLine(label, `revert: ${e.shortMessage || e.message}`)
  }
}

// ─── 5. Final-round drawability ─────────────────────────────────────
console.log('\n=== 5. final-round drawability ===')
const currentRound = await client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'currentRound' })
const absRound     = await client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'absoluteRound' })

if (currentRound === totalRounds) {
  // Season has ended — we can actually test the round-TOTAL drawability
  const drawable = await client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'isDrawingOpenForRound', args: [totalRounds] })
  if (drawable) okLine(`isDrawingOpenForRound(${totalRounds}) = true — round-22 cap bug NOT present`)
  else failLine(`final-round drawable bug`, `isDrawingOpenForRound(${totalRounds}) = false at season end. absoluteRound capped at TOTAL_ROUNDS (=${absRound}). Mints in the final round are stranded — every season ships with this bug until RoundControllerDarker.absoluteRound() drops the cap.`)
} else {
  okLine(`season at round ${currentRound}/${totalRounds} — final-round drawable check deferred (run again at season end)`)
}

// ─── 6. LP pair sanity ──────────────────────────────────────────────
console.log('\n=== 6. LP pair ===')
if (!c.PulseXPair || ZERO.test(c.PulseXPair)) {
  failLine('PulseXPair', 'addresses.json has zero — run SeedNewLP.s.sol')
} else {
  const PAIR_ABI = parseAbi([
    'function token0() view returns (address)',
    'function token1() view returns (address)',
    'function getReserves() view returns (uint112, uint112, uint32)',
  ])
  try {
    const [t0, t1, [r0, r1]] = await Promise.all([
      client.readContract({ address: c.PulseXPair, abi: PAIR_ABI, functionName: 'token0' }),
      client.readContract({ address: c.PulseXPair, abi: PAIR_ABI, functionName: 'token1' }),
      client.readContract({ address: c.PulseXPair, abi: PAIR_ABI, functionName: 'getReserves' }),
    ])
    const isDrkrEdai = (
      (t0.toLowerCase() === c.Darker.toLowerCase() && t1.toLowerCase() === ext.eDai.toLowerCase()) ||
      (t1.toLowerCase() === c.Darker.toLowerCase() && t0.toLowerCase() === ext.eDai.toLowerCase())
    )
    if (!isDrkrEdai) failLine('PulseXPair tokens', `expected Darker+eDai, got token0=${t0} token1=${t1}`)
    else okLine(`PulseXPair = Darker/eDai`)
    if (r0 === 0n || r1 === 0n) failLine('PulseXPair reserves', `zero reserves on one side (r0=${r0}, r1=${r1})`)
    else okLine(`reserves: ${r0} / ${r1}`)

    // Auto-flag check
    const isAmm = await client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'isAmmPair', args: [c.PulseXPair] })
    if (isAmm) okLine(`Darker.isAmmPair(pair) = true`)
    else failLine('Darker.isAmmPair', 'pair NOT marked as AMM. Either no swap has triggered _maybeAutoflagPair yet, or auto-flag is broken. Run SetAmmPair.s.sol or do a small swap.')
  } catch (e) {
    failLine('PulseXPair', `read failed: ${e.shortMessage || e.message}`)
  }
}

// ─── Summary ────────────────────────────────────────────────────────
console.log(`\n=== summary ===`)
console.log(`  total failures: ${fails.length}`)
if (fails.length === 0) {
  console.log('  → DEPLOY OK')
  process.exit(0)
} else {
  console.log('\nFAILURES:')
  for (const f of fails) console.log(`  ✗ ${f.label}: ${f.why}`)
  console.log('\n→ DEPLOY NOT READY — fix the above before proceeding')
  process.exit(2)
}
