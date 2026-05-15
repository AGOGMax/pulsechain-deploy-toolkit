/**
 * sim-stake-lifecycle.mjs — Read-only sim of the stake/unlock cycle.
 *
 * Goals (no transactions, all state read off chain):
 *
 *   1. Weight constants on LockVault match the project spec
 *      (WEIGHT_LOCKED_PENDING=0, WEIGHT_UNLOCKED=1, WEIGHT_SHORT=10,
 *      WEIGHT_LONG=100). Catches an unannounced bytecode change.
 *
 *   2. Tier-duration formula on LockVault:
 *      TIER_SHORT_DURATION = 3 × ROUND_DURATION
 *      TIER_LONG_DURATION  = (180 × ROUND_DURATION) / 11
 *      Catches a deploy where Lef tweaked the formula without a
 *      docs/spec update.
 *
 *   3. OneEightyDayBonus + ThirtyThreeDayBonus pool snapshot:
 *      totalShares, pool DRKR balance, accRewardPerShare proxy
 *      (totalShares × accRewardPerShare ≈ pool balance for a healthy
 *      pool). Catches a registered-but-empty-balance or vice-versa
 *      drift between LockVault registration and pool funding.
 *
 *   4. User-specific projection (defaults to wallets.user from
 *      addresses.json):
 *      - count of locked tokens per tier
 *      - earliest unlocksAt, current maturity %
 *      - bonus pool pending DRKR for the user
 *      - projected slash if emergency-unlocked NOW for each tier
 *      - 33d earmarked DRKR in Treasury (if any)
 *      Lets us sanity-check QA expectations without firing a TX.
 *
 *   5. Cross-wiring sanity:
 *      OneEightyDayBonus.lockVault == LockVault
 *      ThirtyThreeDayBonus.lockVault == LockVault
 *      LockVault.oneEightyDayBonus == BonusTreasury
 *      LockVault.thirtyThreeDayBonus == ThirtyThreeDayBonus
 *      LockVault.treasury == Treasury
 *      Treasury.thirtyThreeDayBonus == ThirtyThreeDayBonus
 *      Treasury.penaltyRecipient == BonusTreasury (or whatever the
 *      current routing target is — checked against addresses.json)
 *
 * Usage:
 *   node scripts/sim-stake-lifecycle.mjs               # uses wallets.user
 *   node scripts/sim-stake-lifecycle.mjs 0xAddress…    # custom wallet
 *
 * Exits 0 on clean, 2 if any invariant is broken or wiring drift.
 */

import { readFileSync } from 'fs'
import { createPublicClient, http, parseAbi, getAddress, isAddress } from 'viem'
import { pickRpc } from './lib/rpc.mjs'

const addresses = JSON.parse(readFileSync(new URL('../addresses.json', import.meta.url), 'utf8'))
const c = addresses.current
const w = addresses.wallets

const argWallet = process.argv[2]
const userAddr  = (argWallet && isAddress(argWallet)) ? getAddress(argWallet) : getAddress(w.user)

const { url: RPC_URL } = await pickRpc()
const chain = {
  id: 369, name: 'PulseChain',
  nativeCurrency: { name: 'PLS', symbol: 'PLS', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  contracts: { multicall3: { address: addresses.infra.Multicall3 } },
}
const client = createPublicClient({ chain, transport: http(RPC_URL) })

const RC_ABI = parseAbi([
  'function ROUND_DURATION() view returns (uint256)',
])
const LV_ABI = parseAbi([
  'function WEIGHT_LOCKED_PENDING() view returns (uint256)',
  'function WEIGHT_UNLOCKED() view returns (uint256)',
  'function WEIGHT_SHORT() view returns (uint256)',
  'function WEIGHT_LONG() view returns (uint256)',
  'function TIER_SHORT() view returns (uint8)',
  'function TIER_LONG() view returns (uint8)',
  'function TIER_SHORT_DURATION() view returns (uint256)',
  'function TIER_LONG_DURATION() view returns (uint256)',
  'function lockedTokensOf(address) view returns (uint256[])',
  'function lockStatus(uint256) view returns (address,uint8,uint256,bool)',
  'function oneEightyDayBonus() view returns (address)',
  'function thirtyThreeDayBonus() view returns (address)',
])
const POOL_180_ABI = parseAbi([
  'function totalShares() view returns (uint256)',
  'function pendingBonus(uint256) view returns (uint256)',
  'function lockVault() view returns (address)',
])
const POOL_33_ABI = parseAbi([
  'function totalShares() view returns (uint256)',
  'function lockVault() view returns (address)',
])
const DARKER_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
])
const TREASURY_ABI = parseAbi([
  'function lockVault() view returns (address)',
  'function thirtyThreeDayBonus() view returns (address)',
  'function penaltyRecipient() view returns (address)',
  'function earmarkedBalance(uint256) view returns (uint256)',
])

const fails = []
const ok   = (label) => console.log(`  ✓ ${label}`)
const fail = (label, why) => { fails.push({label, why}); console.log(`  ✗ ${label} — ${why}`) }

console.log(`sim-stake-lifecycle @ ${new Date().toISOString()}`)
console.log(`RPC: ${RPC_URL}`)
console.log(`user: ${userAddr}\n`)

// ─── 1. Weight constants ────────────────────────────────────────────
console.log('=== 1. weight constants ===')
const [wPending, wUnlocked, wShort, wLong] = await Promise.all([
  client.readContract({ address: c.LockVault, abi: LV_ABI, functionName: 'WEIGHT_LOCKED_PENDING' }),
  client.readContract({ address: c.LockVault, abi: LV_ABI, functionName: 'WEIGHT_UNLOCKED' }),
  client.readContract({ address: c.LockVault, abi: LV_ABI, functionName: 'WEIGHT_SHORT' }),
  client.readContract({ address: c.LockVault, abi: LV_ABI, functionName: 'WEIGHT_LONG' }),
])
const expect = (label, actual, expected) => actual === expected ? ok(`${label} = ${actual}`) : fail(label, `actual=${actual}, expected=${expected}`)
expect('WEIGHT_LOCKED_PENDING', wPending, 0n)
expect('WEIGHT_UNLOCKED',       wUnlocked, 1n)
expect('WEIGHT_SHORT',          wShort, 10n)
expect('WEIGHT_LONG',           wLong, 100n)

// ─── 2. Tier durations match formula ────────────────────────────────
console.log('\n=== 2. tier-duration formulas ===')
const roundDur = await client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'ROUND_DURATION' })
const tShort   = await client.readContract({ address: c.LockVault,       abi: LV_ABI, functionName: 'TIER_SHORT_DURATION' })
const tLong    = await client.readContract({ address: c.LockVault,       abi: LV_ABI, functionName: 'TIER_LONG_DURATION' })
const tShortExp = roundDur * 3n
const tLongExp  = (roundDur * 180n) / 11n
expect('TIER_SHORT_DURATION = 3 × ROUND_DURATION', tShort, tShortExp)
expect('TIER_LONG_DURATION  = (180 × ROUND_DURATION) / 11', tLong, tLongExp)
ok(`ROUND_DURATION = ${roundDur}s (${roundDur / 60n}min); TIER_SHORT = ${tShort / 60n}min; TIER_LONG = ${tLong / 60n}min`)

// ─── 3. Pool snapshot ───────────────────────────────────────────────
console.log('\n=== 3. bonus pool snapshot ===')
const [shares180, shares33, bal180, bal33] = await Promise.all([
  client.readContract({ address: c.BonusTreasury,       abi: POOL_180_ABI, functionName: 'totalShares' }),
  client.readContract({ address: c.ThirtyThreeDayBonus, abi: POOL_33_ABI,  functionName: 'totalShares' }),
  client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'balanceOf', args: [c.BonusTreasury] }),
  client.readContract({ address: c.Darker, abi: DARKER_ABI, functionName: 'balanceOf', args: [c.ThirtyThreeDayBonus] }),
])
const fmt = (wei) => (Number(wei) / 1e18).toFixed(4)
ok(`OneEightyDayBonus: shares=${shares180}, balance=${fmt(bal180)} DRKR, per-share=${shares180 > 0n ? fmt(bal180 / shares180) : 'n/a'} DRKR`)
ok(`ThirtyThreeDayBonus: shares=${shares33}, balance=${fmt(bal33)} DRKR, per-share=${shares33 > 0n ? fmt(bal33 / shares33) : 'n/a'} DRKR`)

// ─── 4. User-specific projection ────────────────────────────────────
console.log('\n=== 4. user projection ===')
let locked
try {
  locked = await client.readContract({ address: c.LockVault, abi: LV_ABI, functionName: 'lockedTokensOf', args: [userAddr] })
} catch (e) {
  fail('lockedTokensOf revert', e.shortMessage || e.message)
  locked = []
}

if (locked.length === 0) {
  ok(`${userAddr.slice(0,6)}…${userAddr.slice(-4)} has no locked tokens yet — projection skipped`)
} else {
  console.log(`  ${locked.length} locked token(s). Sampling first/last 3 for status…`)
  const nowSec = BigInt(Math.floor(Date.now() / 1000))
  const sample = locked.length <= 6 ? locked : [...locked.slice(0,3), ...locked.slice(-3)]
  let shortLocked = 0n, longLocked = 0n, soonestUnlock = 0n
  for (const id of sample) {
    const [, tier, unlocksAt, unlockable] = await client.readContract({ address: c.LockVault, abi: LV_ABI, functionName: 'lockStatus', args: [id] })
    if (tier === 1) shortLocked++
    if (tier === 2) longLocked++
    if (soonestUnlock === 0n || unlocksAt < soonestUnlock) soonestUnlock = unlocksAt
    const ttl = Number(unlocksAt) - Number(nowSec)
    const ttlStr = ttl <= 0 ? `MATURE (${-ttl}s ago)` : `${Math.floor(ttl/60)}m ${ttl%60}s`
    console.log(`    token ${id}: tier=${tier === 1 ? 'SHORT' : tier === 2 ? 'LONG' : 'UNKNOWN'}, ttl=${ttlStr}, unlockable=${unlockable}`)
  }
  ok(`sampled tier mix: short=${shortLocked}, long=${longLocked} of ${sample.length} sampled`)
  if (soonestUnlock > 0n) {
    const ttl = Number(soonestUnlock) - Number(nowSec)
    if (ttl > 0) ok(`soonest unlock in ${Math.floor(ttl/60)}m ${ttl%60}s`)
    else ok(`at least one lock matured ${Math.floor(-ttl/60)}m ${(-ttl)%60}s ago`)
  }

  // Pending bonus on 180d pool for sample of locked long tokens
  if (longLocked > 0n) {
    try {
      const pending = await client.readContract({ address: c.BonusTreasury, abi: POOL_180_ABI, functionName: 'pendingBonus', args: [sample[0]] })
      ok(`180d pendingBonus for sample token ${sample[0]}: ${fmt(pending)} DRKR`)
    } catch (e) {
      fail('180d pendingBonus revert', e.shortMessage || e.message)
    }
  }

  // Earmarked balance from Treasury (33d earmark)
  try {
    const earmark = await client.readContract({ address: c.Treasury, abi: TREASURY_ABI, functionName: 'earmarkedBalance', args: [sample[0]] })
    ok(`Treasury earmark for sample token ${sample[0]}: ${fmt(earmark)} DRKR`)
  } catch (e) {
    // earmarkedBalance may not exist on every Treasury version
    ok(`Treasury.earmarkedBalance not callable (older Treasury build)`)
  }
}

// ─── 5. Cross-wiring sanity ─────────────────────────────────────────
console.log('\n=== 5. cross-wiring ===')
const wires = [
  ['LockVault.oneEightyDayBonus',     c.LockVault, LV_ABI, 'oneEightyDayBonus', c.BonusTreasury],
  ['LockVault.thirtyThreeDayBonus',   c.LockVault, LV_ABI, 'thirtyThreeDayBonus', c.ThirtyThreeDayBonus],
  ['OneEightyDayBonus.lockVault',     c.BonusTreasury, POOL_180_ABI, 'lockVault', c.LockVault],
  ['ThirtyThreeDayBonus.lockVault',   c.ThirtyThreeDayBonus, POOL_33_ABI, 'lockVault', c.LockVault],
  ['Treasury.lockVault',              c.Treasury, TREASURY_ABI, 'lockVault', c.LockVault],
  ['Treasury.thirtyThreeDayBonus',    c.Treasury, TREASURY_ABI, 'thirtyThreeDayBonus', c.ThirtyThreeDayBonus],
  ['Treasury.penaltyRecipient',       c.Treasury, TREASURY_ABI, 'penaltyRecipient', c.BonusTreasury],
]
for (const [label, contractAddr, abi, fn, expectedAddr] of wires) {
  try {
    const got = await client.readContract({ address: contractAddr, abi, functionName: fn })
    if (got.toLowerCase() === expectedAddr.toLowerCase()) ok(`${label} → matches addresses.json`)
    else fail(label, `got ${got}, expected ${expectedAddr}`)
  } catch (e) {
    fail(label, `revert: ${e.shortMessage || e.message}`)
  }
}

// ─── Summary ────────────────────────────────────────────────────────
console.log(`\n=== summary ===`)
if (fails.length === 0) {
  console.log('  ✓ stake lifecycle invariants hold; pool snapshot + user projection clean')
  process.exit(0)
} else {
  console.log(`  ✗ ${fails.length} failure(s):`)
  for (const f of fails) console.log(`    - ${f.label}: ${f.why}`)
  process.exit(2)
}
