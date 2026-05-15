/**
 * sim-jackpot-paths.mjs — Read-only simulation of every jackpot
 * resolution path. NO transactions. Designed to surface the kind of
 * draw-mechanic bugs we've already been bitten by:
 *
 *   1. Final-round cap (absoluteRound() capped at TOTAL_ROUNDS) — round
 *      TOTAL_ROUNDS can never satisfy isDrawingOpenForRound, so its
 *      mints are stranded even though the round-end timestamp passed.
 *
 *   2. Per-round winner pool vs cumulative undrawn pool — owner spec is
 *      "all NFTs eligible until a draw lands." Contract implements
 *      `mintsByRound[N] / WIN_ODDS`. This simulator computes BOTH and
 *      flags rounds where (a) the contract reports no draw possible but
 *      (b) the cumulative model would have produced a winner. Those are
 *      the rounds whose mints are silently disenfranchised.
 *
 *   3. Stuck rounds — `canDraw == false` AND `closeUnderfundedRound`
 *      would also revert (because either drawing-window closed or pool
 *      is empty). Once mints exist in a round and both paths are
 *      blocked, every NFT minted in that round is permanently
 *      unstakeable (LockVault.lockNfTs reverts on root==0).
 *
 * Usage:
 *   node scripts/sim-jackpot-paths.mjs
 *
 * Exits 0 if no jackpot-mechanic risks found, 2 if any round is
 * either stranded or silently disenfranchised under the contract's
 * per-round logic vs the owner spec.
 */

import { readFileSync } from 'fs'
import { createPublicClient, http, parseAbi } from 'viem'
import { pickRpc } from './lib/rpc.mjs'

const addresses = JSON.parse(readFileSync(new URL('../addresses.json', import.meta.url), 'utf8'))
const c = addresses.current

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
  'function TOTAL_ROUNDS() view returns (uint256)',
  'function currentRound() view returns (uint256)',
  'function absoluteRound() view returns (uint256)',
  'function isDrawingOpenForRound(uint256) view returns (bool)',
])
const JP_ABI = parseAbi([
  'function rootByRound(uint256) view returns (bytes32)',
  'function mintsByRound(uint256) view returns (uint256)',
  'function WIN_ODDS() view returns (uint256)',
  'function fixedPayout() view returns (uint256)',
  'function payoutCapMultiplier() view returns (uint256)',
  'function availableJackpotBalance() view returns (uint256)',
  'function canDraw(uint256) view returns (bool)',
  'function quotePayout(uint256) view returns (uint256)',
])
const FC_ABI = parseAbi([
  'function mintsByRound(uint256) view returns (uint256)',
])

console.log(`sim-jackpot-paths @ ${new Date().toISOString()}`)
console.log(`RPC: ${RPC_URL}\n`)

const [totalRounds, currentRound, winOdds, fixedPayout, payCapMul, availableBalance] = await Promise.all([
  client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'TOTAL_ROUNDS' }),
  client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'currentRound' }),
  client.readContract({ address: c.Jackpot,         abi: JP_ABI, functionName: 'WIN_ODDS' }),
  client.readContract({ address: c.Jackpot,         abi: JP_ABI, functionName: 'fixedPayout' }),
  client.readContract({ address: c.Jackpot,         abi: JP_ABI, functionName: 'payoutCapMultiplier' }),
  client.readContract({ address: c.Jackpot,         abi: JP_ABI, functionName: 'availableJackpotBalance' }),
])

console.log(`TOTAL_ROUNDS=${totalRounds}  currentRound=${currentRound}`)
console.log(`WIN_ODDS=${winOdds}  fixedPayout=${fixedPayout / 10n ** 18n} DRKR  payoutCapMul=${payCapMul}`)
console.log(`availableJackpotBalance=${availableBalance / 10n ** 18n} DRKR\n`)

// Fetch per-round state in one batch
const ZERO_ROOT = '0x0000000000000000000000000000000000000000000000000000000000000000'
const EMPTY_SENTINEL = '0x0000000000000000000000000000000000000000000000000000000000000001'

const rounds = []
for (let r = 1n; r <= totalRounds; r++) {
  const [mints, root, drawOpen, contractCanDraw] = await Promise.all([
    client.readContract({ address: c.FuelCellV2, abi: FC_ABI, functionName: 'mintsByRound', args: [r] }),
    client.readContract({ address: c.Jackpot,    abi: JP_ABI, functionName: 'rootByRound',  args: [r] }),
    client.readContract({ address: c.RoundController, abi: RC_ABI, functionName: 'isDrawingOpenForRound', args: [r] }),
    client.readContract({ address: c.Jackpot,    abi: JP_ABI, functionName: 'canDraw',      args: [r] }),
  ])
  rounds.push({ r: Number(r), mints, root, drawOpen, contractCanDraw })
}

// ─── Per-round analysis ─────────────────────────────────────────────
console.log('=== per-round state ===')
console.log('round | mints | root             | drawOpen | canDraw | per-round winners | cumulative pool | cumul winners')
console.log('------+-------+------------------+----------+---------+-------------------+-----------------+--------------')

let cumulativeUndrawnMints = 0n
const stranded = []
const disenfranchised = []
const drawn = []

for (const row of rounds) {
  const isDrawn       = row.root !== ZERO_ROOT
  const isEmptySent   = row.root === EMPTY_SENTINEL
  const perRoundWin   = row.mints / winOdds

  // Cumulative model (owner spec): sum mints of rounds without a real
  // (non-sentinel and non-zero) root, up to and including this round
  if (!isDrawn) cumulativeUndrawnMints += row.mints
  const cumulativeWin = cumulativeUndrawnMints / winOdds

  const rootShort = isDrawn ? (isEmptySent ? 'sentinel(empty)' : row.root.slice(0,10) + '…') : 'unset            '
  const drawOpenStr = row.drawOpen ? 'yes' : 'no '
  const canDrawStr  = row.contractCanDraw ? 'yes' : 'no '

  console.log(
    `  ${String(row.r).padStart(3)} | ${String(row.mints).padStart(5)} | ${rootShort.padEnd(16)} | ${drawOpenStr.padEnd(8)} | ${canDrawStr.padEnd(7)} | ${String(perRoundWin).padStart(17)} | ${String(cumulativeUndrawnMints).padStart(15)} | ${String(cumulativeWin).padStart(13)}`
  )

  // Stranded: mints exist, not drawn, and neither path works
  if (row.mints > 0n && !isDrawn && !row.drawOpen) {
    stranded.push({ r: row.r, mints: row.mints, reason: 'drawing-window closed (final-round cap?)' })
  }

  // Disenfranchised: mints exist, drawing open, contract says canDraw=false,
  // but cumulative model would have produced a winner
  if (row.mints > 0n && !isDrawn && row.drawOpen && !row.contractCanDraw && cumulativeWin > 0n) {
    disenfranchised.push({
      r: row.r,
      perRoundWin,
      cumulativeWin,
      mints: row.mints,
      cumulativeMints: cumulativeUndrawnMints,
    })
  }

  // If round drew, reset cumulative pool (the draw consumed eligibility)
  if (isDrawn && !isEmptySent) {
    drawn.push({ r: row.r, root: row.root })
    cumulativeUndrawnMints = 0n
  }
}

// ─── Diagnosis ──────────────────────────────────────────────────────
console.log('\n=== diagnosis ===')
console.log(`rounds drawn (with winners):    ${drawn.length}`)
console.log(`rounds with mints, not drawn:   ${rounds.filter(r => r.mints > 0n && r.root === ZERO_ROOT).length}`)
console.log(`rounds stranded:                ${stranded.length}`)
console.log(`rounds silently disenfranchised: ${disenfranchised.length}`)

if (stranded.length) {
  console.log('\n🐛 STRANDED ROUNDS (mints exist but no resolution path):')
  for (const s of stranded) {
    console.log(`  round ${s.r}: ${s.mints} mints, ${s.reason}`)
  }
  console.log('  → LockVault.lockNfTs reverts on these NFTs (JackpotNotResolved).')
  console.log('  → Mainnet fix: forceCloseRound owner path or timeout-based escape.')
}

if (disenfranchised.length) {
  console.log('\n🐛 SILENTLY DISENFRANCHISED ROUNDS (per-round math says 0 winners, cumulative math says >0):')
  for (const d of disenfranchised) {
    console.log(`  round ${d.r}: per-round ${d.mints}/${winOdds}=${d.perRoundWin} winners,`)
    console.log(`             cumulative ${d.cumulativeMints}/${winOdds}=${d.cumulativeWin} winners`)
  }
  console.log('  → Contract uses mintsByRound[N] for canDraw / closeUnderfundedRound.')
  console.log('  → Owner spec: "all NFTs eligible until a draw" — should use cumulative undrawn mints.')
}

// ─── Specific bug fingerprints ──────────────────────────────────────
console.log('\n=== specific bug checks ===')
const tr = rounds.find(r => r.r === Number(totalRounds))
if (tr && currentRound === totalRounds) {
  if (!tr.drawOpen) console.log(`  ✗ FINAL-ROUND CAP BUG: isDrawingOpenForRound(${totalRounds}) = false at season end. absoluteRound() capped, round never resolvable.`)
  else console.log(`  ✓ final-round drawing window opens correctly`)
}

const exitCode = (stranded.length + disenfranchised.length) > 0 ? 2 : 0
console.log(`\n→ ${exitCode === 0 ? 'jackpot mechanics look sound' : 'jackpot mechanic risks detected — see above'}`)
process.exit(exitCode)
