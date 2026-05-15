/**
 * sync-broadcast-addresses.mjs — Reconcile addresses.json with the
 * actually-deployed contracts from the latest forge broadcast.
 *
 * Why this exists: on 2026-05-15, `DeployFresh._persistAddresses`
 * wrote PREDICTED addresses to addresses.json (forge's local sim
 * predictions from CREATE nonces) instead of the actually-deployed
 * ones. The mismatch happened after a Cloudflare 521 mid-broadcast
 * caused forge to replay its simulation — replay incremented the
 * sim's CREATE counter past the on-chain nonce, so predicted ≠ real.
 *
 * This script reads the actual addresses from
 *   contracts/broadcast/DeployFresh.s.sol/369/run-latest.json
 * (which is the source of truth — it contains tx hashes + receipts
 * for each CREATE transaction that actually landed) and writes them
 * back into addresses.json, overwriting whatever forge wrote.
 *
 * Idempotent — if addresses.json already matches the broadcast log,
 * this is a no-op.
 *
 * Usage:
 *   node scripts/sync-broadcast-addresses.mjs
 *
 * Designed to chain immediately after `forge script DeployFresh`
 * in run-deploy.sh, before the verification gate runs.
 *
 * Exits 0 on success (or no-op), 1 if the broadcast log is missing,
 * 2 if a contract that should be in the log isn't found.
 */

import { readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')

const BROADCAST_LOG = join(REPO_ROOT, 'contracts/broadcast/DeployFresh.s.sol/369/run-latest.json')
const ADDRESSES_JSON = join(REPO_ROOT, 'addresses.json')

let log
try {
  log = JSON.parse(readFileSync(BROADCAST_LOG, 'utf8'))
} catch (e) {
  console.error(`✗ Cannot read broadcast log: ${BROADCAST_LOG}`)
  console.error(`  Did the forge deploy actually run? Original error: ${e.message}`)
  process.exit(1)
}

const txs = log.transactions || []
const receipts = log.receipts || []
const receiptByHash = new Map(receipts.map(r => [r.transactionHash, r]))

// Build a map: contractName → contractAddress (only for txs that
// succeeded on chain). The CREATE transaction type field is what
// forge uses to flag contract deployments.
const creates = txs.filter(t => t.transactionType === 'CREATE' || t.transactionType === 'CREATE2')
const deployed = {}
for (const t of creates) {
  if (!t.contractName || !t.contractAddress) continue
  const r = receiptByHash.get(t.hash)
  if (!r || r.status !== '0x1') {
    console.warn(`⚠ ${t.contractName} CREATE tx ${t.hash} did not succeed (status=${r?.status ?? 'NONE'}); skipping`)
    continue
  }
  deployed[t.contractName] = t.contractAddress
}

// Map deploy-script contract names → addresses.json keys
const KEY_MAP = {
  Darker:                'Darker',
  FuelCellV2:            'FuelCellV2',
  RoundControllerDarker: 'RoundController',
  TreasuryDarker:        'Treasury',
  JackpotDarker:         'Jackpot',
  SacrificeVault:        'SacrificeVault',
  eDaiConverter:         'eDaiConverter',
  Faucet:                'Faucet',
  LockVault:             'LockVault',
  OneEightyDayBonus:     'BonusTreasury',
  ThirtyThreeDayBonus:   'ThirtyThreeDayBonus',
  LaunchControlDarker:   'LaunchControl',
}

const addresses = JSON.parse(readFileSync(ADDRESSES_JSON, 'utf8'))
const before = JSON.stringify(addresses.current)

const mismatches = []
const writtenChanges = []

// EIP-55 checksum the addresses (forge's broadcast log uses lower case).
// Match the existing checksumming style in addresses.json by using
// viem's getAddress.
import { getAddress } from 'viem'

for (const [contractName, jsonKey] of Object.entries(KEY_MAP)) {
  const realAddr = deployed[contractName]
  if (!realAddr) {
    console.error(`✗ Broadcast log missing CREATE for ${contractName}`)
    mismatches.push({ key: jsonKey, contractName, reason: 'missing in broadcast log' })
    continue
  }
  const realChecksum = getAddress(realAddr)
  const inJson = addresses.current[jsonKey]

  if (!inJson || inJson.toLowerCase() !== realAddr.toLowerCase()) {
    console.log(`  ${jsonKey.padEnd(22)} ${inJson ?? '(missing)'}  →  ${realChecksum}`)
    addresses.current[jsonKey] = realChecksum
    writtenChanges.push({ key: jsonKey, was: inJson, now: realChecksum })
  } else {
    // Already matches — but make sure casing is checksum form
    if (inJson !== realChecksum) addresses.current[jsonKey] = realChecksum
  }
}

const after = JSON.stringify(addresses.current)

if (mismatches.length > 0) {
  console.error('\n✗ Broadcast log incomplete — refusing to write a half-baked addresses.json')
  for (const m of mismatches) console.error(`  - ${m.key} (${m.contractName}): ${m.reason}`)
  process.exit(2)
}

if (before === after) {
  console.log('sync-broadcast-addresses: addresses.json already matches broadcast log — no-op')
  process.exit(0)
}

writeFileSync(ADDRESSES_JSON, JSON.stringify(addresses, null, 2) + '\n')
console.log(`\n✓ addresses.json synced with broadcast log (${writtenChanges.length} change(s) written)`)
console.log(`  Re-run the verification gate to confirm the new addresses are live on chain.`)
process.exit(0)
