// Independent on-chain audit of the SIP-046 ballot.gg poll.
//
// Run from the repo root:   node scripts/sip046-audit.mjs
// Read-only (GET + read-only contract calls). CSVs land in scratchpad/audit-reports/.
//
// Differs from sip044/sip045-audit.mjs because the poll itself differs:
//   * Snapshot-oracle contract: each accepted `cast-my-vote` carries the
//     server-signed, contract-verified balance (snapshot-locked / snapshot-unlocked).
//     Only SUCCESSFUL calls registered a vote; the recorded power is authoritative.
//   * Balances come from the node's consensus state (`/v2/accounts?tip=`), not the
//     deprecated `/extended/v1/address/{a}/stx?until_block=` which reports locked=0
//     for PoX-5 stakes.
//   * PoX-5 has no pox-addr, so BTC dust can only be mapped if the stacker
//     endpoints still return something for the poll's cycles (reported either way).

import fs from 'fs'
import path from 'path'
import { hexToCV, cvToJSON } from '@stacks/transactions'

// ─── Poll Configuration ───────────────────────────────────────────────────────
const POLL_TITLE = 'SIP-046: Stacks 4.1 and Clarity 7'
const POLL_URL = 'https://ballot.gg/8add8bbe-fe20-40be-be11-3a01a08c9400/1NGYzWDPW6xN9sRfn9N1vivEQrGCj93ZEx'

const CONTRACT_ADDRESS = 'SP2NK4JSD4FC36P88E217XMKRCK74F1FH69MEASFA'
const CONTRACT_NAME = 'ballot-sip-046-stacks-4-0tqFF'
const CONTRACT_ID = `${CONTRACT_ADDRESS}.${CONTRACT_NAME}`

const SNAPSHOT_BLOCK = 9520000 // Stacks block height (voting power)
const START_BLOCK = 976560 // Bitcoin (burn) block height
const END_BLOCK = 978350 // Bitcoin (burn) block height

const YES_OPTION_ID = 'a44af663-db50-455f-99a2-7ef105347c89'
const NO_OPTION_ID = '46a71b65-1813-4672-83f4-8b54042b6631'
const YES_LABEL = 'Yes - In favor of SIP-046'
const NO_LABEL = 'No - Not in favor of SIP-046'

const STX_YES_ADDR = 'SP000000000F5JQ6BAK9582TC1M6TSKKZWS'
const STX_NO_ADDR = 'SP00000000001Q6YBAK9582TC1M6VRVGWW6'

const BTC_YES_ADDR = '11111111114Pz8NZSx6YHoTaWpSiNH9'
const BTC_NO_ADDR = '11111111111hbmNftsTSgeVCAARp6H'

const POX_CYCLES = [147, 148]

const OUT_DIR = 'scratchpad/audit-reports'

// ─── API Configuration ────────────────────────────────────────────────────────
// Keyed Hiro first, the project's fallback provider second (both from constants).
const readConstant = name => {
  try {
    return fs.readFileSync('common/constants.js', 'utf8').match(new RegExp(`${name}:\\s*"([^"]+)"`))?.[1]
  } catch { return undefined }
}
const HIRO = 'https://api.mainnet.hiro.so'
const API_KEY = process.env.STACKS_API_KEY || readConstant('STACKS_API_KEY')
const FALLBACK = process.env.STACKS_FALLBACK_API_URL || readConstant('STACKS_QUICKNODE_API_URL')
const MEMPOOL_API = 'https://mempool.space/api'

const PAGE_LIMIT = 50
const sleep = ms => new Promise(res => setTimeout(res, ms))

const providers = () => {
  const list = [{ base: HIRO, headers: { Accept: 'application/json', ...(API_KEY ? { 'x-api-key': API_KEY } : {}) } }]
  if (FALLBACK) list.push({ base: FALLBACK, headers: { Accept: 'application/json' } })
  return list
}

// A failed read must never become a zero balance, so this throws after retries.
const stacksFetch = async (pathname, init = {}) => {
  let lastError
  for (let attempt = 0; attempt < 6; attempt++) {
    for (const { base, headers } of providers()) {
      try {
        const res = await fetch(base + pathname, {
          ...init,
          headers: { ...headers, ...(init.headers || {}) },
          signal: AbortSignal.timeout(30_000),
        })
        if (!res.ok) throw new Error(`HTTP ${res.status} ${pathname.split('?')[0]}`)
        return await res.json()
      } catch (err) { lastError = err }
    }
    await sleep(2_000)
  }
  throw lastError
}

const externalFetch = async url => {
  let lastError
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
      return await res.json()
    } catch (err) { lastError = err; await sleep(2_000) }
  }
  throw lastError
}

const optionLabel = id => (id === YES_OPTION_ID ? YES_LABEL : id === NO_OPTION_ID ? NO_LABEL : id)
const uintRepr = repr => (/^u\d+$/.test(repr || '') ? Number(repr.slice(1)) : null)

const fetchAllAddressTransactions = async principal => {
  const all = []
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const { results = [], total } = await stacksFetch(
      `/extended/v1/address/${principal}/transactions?limit=${PAGE_LIMIT}&offset=${offset}`
    )
    all.push(...results)
    if (results.length < PAGE_LIMIT || all.length >= total) break
  }
  return all
}

// ─── Balances at the snapshot (node consensus state) ─────────────────────────
let snapshotTip = null
let snapshotBlockInfo = null
const getSnapshotTip = async () => {
  if (!snapshotTip) {
    snapshotBlockInfo = await stacksFetch(`/extended/v2/blocks/${SNAPSHOT_BLOCK}`)
    snapshotTip = String(snapshotBlockInfo.index_block_hash || '').replace(/^0x/, '')
    if (!/^[0-9a-f]{64}$/i.test(snapshotTip)) throw new Error('No index_block_hash for snapshot block')
  }
  return snapshotTip
}

const MICRO = 1000000n
const balanceCache = new Map()
const getBalanceAtSnapshot = async address => {
  if (balanceCache.has(address)) return balanceCache.get(address)
  const tip = await getSnapshotTip()
  const account = await stacksFetch(`/v2/accounts/${address}?proof=0&tip=${tip}`)
  if (typeof account?.balance !== 'string' || typeof account?.locked !== 'string') {
    throw new Error(`Unexpected account response for ${address}`)
  }
  // Node `balance` is the UNLOCKED part only. Floor each part separately, like the site.
  const locked = Number(BigInt(account.locked) / MICRO)
  const unlocked = Number(BigInt(account.balance) / MICRO)
  const result = { locked, unlocked, total: locked + unlocked }
  balanceCache.set(address, result)
  return result
}

const fetchBalancesForAddresses = async addresses => {
  const map = new Map()
  for (let i = 0; i < addresses.length; i += 5) {
    const batch = addresses.slice(i, i + 5)
    const results = await Promise.all(batch.map(getBalanceAtSnapshot))
    batch.forEach((a, idx) => map.set(a, results[idx]))
  }
  return map
}

// ─── 1. Contract votes ───────────────────────────────────────────────────────
const getContractVotes = async () => {
  console.log('=== 1. Contract votes (cast-my-vote) ===')
  const txs = await fetchAllAddressTransactions(CONTRACT_ID)
  const voteTxs = txs.filter(tx => tx.tx_type === 'contract_call' && tx.contract_call?.function_name === 'cast-my-vote')
  const accepted = voteTxs.filter(tx => tx.tx_status === 'success')
  const rejected = voteTxs.filter(tx => tx.tx_status !== 'success')
  console.log(`  ${txs.length} contract txs, ${voteTxs.length} cast-my-vote: ${accepted.length} accepted, ${rejected.length} rejected`)

  const seen = new Set()
  const votes = []
  const anomalies = []
  for (const tx of accepted) {
    const args = Object.fromEntries((tx.contract_call.function_args || []).map(a => [a.name, a.repr]))
    const options = (args.vote || '').match(/"([^"]+)"/g)?.map(m => m.replace(/"/g, '')) || []
    const recLocked = uintRepr(args['snapshot-locked'])
    const recUnlocked = uintRepr(args['snapshot-unlocked'])
    if (seen.has(tx.sender_address)) anomalies.push(`duplicate accepted vote from ${tx.sender_address}`)
    seen.add(tx.sender_address)
    if (options.length !== 1) anomalies.push(`${tx.tx_id}: ${options.length} options in an FPTP vote`)
    if (recLocked === null || recUnlocked === null) anomalies.push(`${tx.tx_id}: missing snapshot args`)
    if (tx.burn_block_height < START_BLOCK || tx.burn_block_height > END_BLOCK) {
      anomalies.push(`${tx.tx_id}: accepted at burn height ${tx.burn_block_height}, outside the window`)
    }
    votes.push({ tx, optionId: options[0], recLocked, recUnlocked })
  }

  const balances = await fetchBalancesForAddresses(votes.map(v => v.tx.sender_address))
  const results = votes.map(({ tx, optionId, recLocked, recUnlocked }) => {
    const node = balances.get(tx.sender_address)
    const recordedPower = recLocked + recUnlocked
    const powerMatches = node.total === recordedPower
    if (!powerMatches) anomalies.push(`${tx.sender_address}: recorded power ${recordedPower} != node ${node.total}`)
    return {
      address: tx.sender_address,
      vote: optionLabel(optionId),
      optionId,
      // Recorded on-chain power is what the contract counted. The node supplies the
      // true locked/unlocked split whenever it adds up to that same power.
      votingPower: recordedPower,
      locked: powerMatches ? node.locked : recLocked,
      unlocked: powerMatches ? node.unlocked : recUnlocked,
      recordedLocked: recLocked,
      recordedUnlocked: recUnlocked,
      txStatus: tx.tx_status,
      txId: tx.tx_id,
      blockHeight: tx.block_height,
      burnBlockHeight: tx.burn_block_height,
      method: 'contract',
    }
  })

  const rejectedRows = rejected.map(tx => ({
    address: tx.sender_address,
    txStatus: tx.tx_status,
    txId: tx.tx_id,
    result: tx.tx_result?.repr || '',
    burnBlockHeight: tx.burn_block_height,
    votedLaterOk: seen.has(tx.sender_address),
  }))
  return { results, rejectedRows, anomalies }
}

const getContractResults = async () => {
  const call = async fn => {
    const res = await stacksFetch(`/v2/contracts/call-read/${CONTRACT_ADDRESS}/${CONTRACT_NAME}/${fn}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: CONTRACT_ADDRESS, arguments: [] }),
    })
    if (!res.okay) throw new Error(`${fn} failed: ${res.cause}`)
    return cvToJSON(hexToCV(res.result)).value.value
  }
  const r = await call('get-results')
  const c = await call('get-config')
  const byOption = {}
  r.options.value.forEach((o, i) => {
    const split = r['results-with-locked-and-unlocked-stx'].value[i].value
    byOption[o.value] = {
      total: Number(r.results.value[i].value),
      locked: Number(split['locked-stx'].value),
      unlocked: Number(split['unlocked-stx'].value),
    }
  })
  return {
    byOption,
    voters: Number(r.total.value),
    totalVotes: Number(r['total-votes'].value),
    config: { start: Number(c.start.value), end: Number(c.end.value), snapshot: Number(c.snapshot.value) },
  }
}

// ─── 2. STX dust votes ───────────────────────────────────────────────────────
const getStxDustVotes = async () => {
  console.log('\n=== 2. STX dust votes ===')
  const events = []
  const excluded = []
  for (const [dustAddress, optionId] of [[STX_YES_ADDR, YES_OPTION_ID], [STX_NO_ADDR, NO_OPTION_ID]]) {
    const txs = await fetchAllAddressTransactions(dustAddress)
    console.log(`  ${dustAddress}: ${txs.length} txs`)
    for (const tx of txs) {
      if (tx.tx_type !== 'token_transfer') continue
      if (tx.token_transfer?.recipient_address?.toLowerCase() !== dustAddress.toLowerCase()) continue
      const evt = {
        address: tx.sender_address, optionId, txId: tx.tx_id, txStatus: tx.tx_status,
        nonce: tx.nonce, blockHeight: tx.block_height, burnBlockHeight: tx.burn_block_height,
      }
      const inWindow = tx.burn_block_height >= START_BLOCK && tx.burn_block_height <= END_BLOCK
      if (!inWindow) excluded.push({ ...evt, reason: 'outside voting window' })
      else if (tx.tx_status !== 'success') excluded.push({ ...evt, reason: `tx ${tx.tx_status}` })
      else events.push(evt)
    }
  }

  // One vote per sender: the earliest in-window transfer wins.
  const first = new Map()
  const conflicting = []
  for (const evt of events.sort((a, b) => a.blockHeight - b.blockHeight || a.nonce - b.nonce)) {
    const prev = first.get(evt.address)
    if (!prev) first.set(evt.address, evt)
    else if (prev.optionId !== evt.optionId) conflicting.push(evt)
  }

  const balances = await fetchBalancesForAddresses([...first.keys()])
  const results = [...first.values()].map(evt => {
    const bal = balances.get(evt.address)
    return {
      address: evt.address, vote: optionLabel(evt.optionId), optionId: evt.optionId,
      votingPower: bal.total, locked: bal.locked, unlocked: bal.unlocked,
      txStatus: evt.txStatus, txId: evt.txId, blockHeight: evt.blockHeight,
      burnBlockHeight: evt.burnBlockHeight, method: 'stx-dust',
    }
  })
  console.log(`  ${events.length} in-window transfers, ${first.size} unique senders, ${excluded.length} excluded, ${conflicting.length} conflicting`)
  return { results, excluded, conflicting }
}

// ─── 3. BTC dust votes ───────────────────────────────────────────────────────
const fetchBtcSenders = async btcAddress => {
  const stats = await externalFetch(`${MEMPOOL_API}/address/${btcAddress}`)
  const events = []
  let lastTxid = null
  let fetched = 0
  for (;;) {
    const txs = await externalFetch(`${MEMPOOL_API}/address/${btcAddress}/txs/chain${lastTxid ? `/${lastTxid}` : ''}`)
    if (!txs.length) break
    fetched += txs.length
    for (const tx of txs) {
      const h = tx.status?.block_height
      const inWindow = tx.status?.confirmed && h >= START_BLOCK && h <= END_BLOCK
      for (const sender of new Set(tx.vin.map(v => v.prevout?.scriptpubkey_address).filter(Boolean))) {
        events.push({ address: sender, txId: tx.txid, blockHeight: h, inWindow })
      }
    }
    lastTxid = txs[txs.length - 1].txid
    if (txs.length < 25) break
  }
  console.log(`  ${btcAddress}: ${stats.chain_stats.tx_count} confirmed txs on chain, ${fetched} fetched`)
  return events
}

const buildBtcToStxMap = async () => {
  const map = new Map()
  for (const cycle of POX_CYCLES) {
    let stackersSeen = 0
    for (let sOff = 0, sTotal = Infinity; sOff < sTotal; sOff += PAGE_LIMIT) {
      const { total, results: signers } = await stacksFetch(`/extended/v2/pox/cycles/${cycle}/signers?limit=${PAGE_LIMIT}&offset=${sOff}`)
      sTotal = total
      for (const { signing_key } of signers) {
        for (let off = 0, tot = Infinity; off < tot; off += PAGE_LIMIT) {
          const { total: t, results: stackers } = await stacksFetch(
            `/extended/v2/pox/cycles/${cycle}/signers/${signing_key}/stackers?limit=${PAGE_LIMIT}&offset=${off}`
          )
          tot = t
          for (const { pox_address, stacker_address } of stackers) {
            stackersSeen++
            if (!map.has(pox_address)) map.set(pox_address, new Set())
            map.get(pox_address).add(stacker_address)
          }
        }
      }
    }
    console.log(`  PoX cycle ${cycle}: ${stackersSeen} stacker records`)
  }
  return map
}

const getBtcDustVotes = async () => {
  console.log('\n=== 3. BTC dust votes ===')
  const yes = await fetchBtcSenders(BTC_YES_ADDR)
  const no = await fetchBtcSenders(BTC_NO_ADDR)
  const all = [
    ...yes.map(e => ({ ...e, optionId: YES_OPTION_ID })),
    ...no.map(e => ({ ...e, optionId: NO_OPTION_ID })),
  ]
  if (all.length === 0) {
    console.log('  No BTC dust transactions at either address: skipping the PoX map build.')
    return { results: [], rawTxCount: 0, unmapped: [] }
  }

  const map = await buildBtcToStxMap()
  const results = []
  const unmapped = []
  for (const evt of all.filter(e => e.inWindow)) {
    const stxAddrs = [...(map.get(evt.address) || [])]
    if (!stxAddrs.length) { unmapped.push(evt); continue }
    for (const addr of stxAddrs) {
      const bal = await getBalanceAtSnapshot(addr)
      if (bal.total > 0 && !results.some(r => r.address === addr)) {
        results.push({
          address: addr, vote: optionLabel(evt.optionId), optionId: evt.optionId,
          votingPower: bal.total, locked: bal.locked, unlocked: bal.unlocked,
          txStatus: 'success', txId: evt.txId, blockHeight: evt.blockHeight,
          burnBlockHeight: evt.blockHeight, method: 'btc-dust',
        })
      }
    }
  }
  return { results, rawTxCount: all.length, unmapped }
}

// ─── Output helpers ──────────────────────────────────────────────────────────
const fmt = n => n.toLocaleString('en-US')
const pct = (n, d) => (d > 0 ? ((n / d) * 100).toFixed(2) + '%' : 'n/a')
const tally = votes => {
  const side = id => {
    const v = votes.filter(x => x.optionId === id)
    return {
      voters: v.length,
      total: v.reduce((s, x) => s + x.votingPower, 0),
      locked: v.reduce((s, x) => s + x.locked, 0),
      unlocked: v.reduce((s, x) => s + x.unlocked, 0),
    }
  }
  return { yes: side(YES_OPTION_ID), no: side(NO_OPTION_ID) }
}
const printTally = (label, t) => {
  console.log(`\n── ${label} ──`)
  for (const [name, s] of [['YES', t.yes], ['NO ', t.no]]) {
    console.log(`  ${name} voters ${String(s.voters).padStart(4)} | total ${fmt(s.total).padStart(12)} | locked ${fmt(s.locked).padStart(12)} | unlocked ${fmt(s.unlocked).padStart(12)}`)
  }
}

const writeCsv = (filename, records) => {
  const headers = ['address', 'vote', 'voting_method', 'voting_power_stx', 'locked_stx', 'unlocked_stx', 'tx_status', 'tx_id', 'block_height', 'burn_block_height']
  const keys = ['address', 'vote', 'method', 'votingPower', 'locked', 'unlocked', 'txStatus', 'txId', 'blockHeight', 'burnBlockHeight']
  const esc = v => { const s = String(v ?? ''); return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  const lines = [headers.join(','), ...records.map(r => keys.map(k => esc(r[k])).join(','))]
  const file = path.join(OUT_DIR, filename)
  fs.writeFileSync(file, lines.join('\n') + '\n')
  console.log(`  Wrote ${records.length} rows → ${file}`)
}

// ─── Main ────────────────────────────────────────────────────────────────────
const main = async () => {
  console.log(`\nBallot.gg audit: ${POLL_TITLE}\n${POLL_URL}\ncontract ${CONTRACT_ID}\nsnapshot Stacks block ${SNAPSHOT_BLOCK} | window BTC ${START_BLOCK}-${END_BLOCK}\n`)

  const btcTip = await externalFetch(`${MEMPOOL_API}/blocks/tip/height`)
  await getSnapshotTip()
  console.log(`Bitcoin tip ${btcTip} → poll is ${btcTip > END_BLOCK ? 'CLOSED' : 'STILL OPEN (results not final)'}`)
  console.log(`Snapshot block ${SNAPSHOT_BLOCK} was mined at Bitcoin block ${snapshotBlockInfo.burn_block_height} (${snapshotBlockInfo.block_time_iso})\n`)

  const contract = await getContractVotes()
  const onChain = await getContractResults()
  const dust = await getStxDustVotes()
  const btc = await getBtcDustVotes()

  const cT = tally(contract.results)
  printTally('Contract votes (accepted on-chain)', cT)
  printTally('STX dust votes', tally(dust.results))
  printTally('BTC dust votes', tally(btc.results))

  // Cross-check the contract layer against the contract's own get-results.
  const oy = onChain.byOption[YES_OPTION_ID], on = onChain.byOption[NO_OPTION_ID]
  const recSum = id => contract.results.filter(v => v.optionId === id)
    .reduce((s, v) => ({ l: s.l + v.recordedLocked, u: s.u + v.recordedUnlocked }), { l: 0, u: 0 })
  const ry = recSum(YES_OPTION_ID), rn = recSum(NO_OPTION_ID)
  const checks = [
    ['config start (BTC)', onChain.config.start, START_BLOCK],
    ['config end (BTC)', onChain.config.end, END_BLOCK],
    ['config snapshot (Stacks)', onChain.config.snapshot, SNAPSHOT_BLOCK],
    ['voters', onChain.voters, contract.results.length],
    ['YES total', oy.total, cT.yes.total],
    ['NO total', on.total, cT.no.total],
    ['YES locked (as recorded)', oy.locked, ry.l],
    ['YES unlocked (as recorded)', oy.unlocked, ry.u],
    ['NO locked (as recorded)', on.locked, rn.l],
    ['NO unlocked (as recorded)', on.unlocked, rn.u],
    ['total votes', onChain.totalVotes, cT.yes.total + cT.no.total],
  ]
  console.log('\n── Cross-check: contract get-results / get-config vs this audit ──')
  let allMatch = true
  for (const [label, chain, audit] of checks) {
    const ok = chain === audit
    if (!ok) allMatch = false
    console.log(`  ${ok ? 'OK ' : 'XX '} ${label.padEnd(28)} chain ${fmt(chain).padStart(12)} | audit ${fmt(audit).padStart(12)}`)
  }

  const splitFixes = contract.results.filter(v => v.locked !== v.recordedLocked)
  if (splitFixes.length) {
    console.log('\n── Locked/unlocked split corrected from node state (power unchanged) ──')
    for (const v of splitFixes) {
      console.log(`  ${v.address}: recorded ${fmt(v.recordedLocked)} / ${fmt(v.recordedUnlocked)} → node ${fmt(v.locked)} / ${fmt(v.unlocked)}`)
    }
  }

  // "As displayed" = every channel added up (the site does not dedupe across channels).
  const allVotes = [...contract.results, ...dust.results, ...btc.results].filter(v => v.votingPower > 0)
  const zeroPower = [...contract.results, ...dust.results, ...btc.results].filter(v => v.votingPower <= 0)
  const displayed = tally(allVotes)
  printTally('ALL CHANNELS (as ballot.gg adds them up)', displayed)

  // Unique = one vote per wallet; contract > stx-dust > btc-dust.
  const priority = { contract: 0, 'stx-dust': 1, 'btc-dust': 2 }
  const deduped = new Map()
  const multiChannel = []
  for (const v of allVotes) {
    const prev = deduped.get(v.address)
    if (prev) multiChannel.push({ address: v.address, kept: priority[v.method] < priority[prev.method] ? v : prev, dropped: priority[v.method] < priority[prev.method] ? prev : v })
    if (!prev || priority[v.method] < priority[prev.method]) deduped.set(v.address, v)
  }
  const dedupedVotes = [...deduped.values()]
  const unique = tally(dedupedVotes)
  printTally('UNIQUE VOTING POWER (one vote per wallet)', unique)

  console.log('\n── Multi-channel wallets ──')
  if (!multiChannel.length) console.log('  none')
  for (const m of multiChannel) {
    console.log(`  ${m.address}: kept ${m.kept.method} (${m.kept.vote}), dropped ${m.dropped.method} (${m.dropped.vote}), ${fmt(m.dropped.votingPower)} STX`)
  }

  console.log('\n── Not counted ──')
  console.log(`  rejected cast-my-vote txs: ${contract.rejectedRows.length}`)
  for (const r of contract.rejectedRows) console.log(`    ${r.address} ${r.txStatus} ${r.result} burn ${r.burnBlockHeight} ${r.txId}${r.votedLaterOk ? ' (same wallet has an accepted vote)' : ''}`)
  console.log(`  excluded STX dust transfers: ${dust.excluded.length}`)
  for (const e of dust.excluded) console.log(`    ${e.address} ${e.reason} burn ${e.burnBlockHeight} ${e.txId}`)
  console.log(`  STX dust senders who later sent to the other option (first vote kept): ${dust.conflicting.length}`)
  for (const e of dust.conflicting) console.log(`    ${e.address} ${e.txId}`)
  console.log(`  BTC dust txs: ${btc.rawTxCount}, unmapped in-window senders: ${btc.unmapped.length}`)
  for (const e of btc.unmapped) console.log(`    ${e.address} ${e.txId}`)
  console.log(`  zero-power voters (under 1 STX at snapshot): ${zeroPower.length}`)
  for (const v of zeroPower) console.log(`    ${v.address} ${v.method} ${v.vote}`)

  console.log('\n── Anomalies ──')
  if (!contract.anomalies.length) console.log('  none')
  for (const a of contract.anomalies) console.log(`  ${a}`)

  // SIP-046 pass criteria, on unique voting power.
  const stakedTotal = unique.yes.locked + unique.no.locked
  const liquidTotal = unique.yes.unlocked + unique.no.unlocked
  console.log('\n── SIP-046 pass criteria (unique voting power) ──')
  console.log(`  staked STX participating: ${fmt(stakedTotal)} (needs ≥ 80,000,000) → ${stakedTotal >= 80_000_000 ? 'MET' : 'NOT MET'}`)
  console.log(`  staked YES share: ${pct(unique.yes.locked, stakedTotal)} (needs ≥ 80%) → ${stakedTotal > 0 && unique.yes.locked / stakedTotal >= 0.8 ? 'MET' : 'NOT MET'}`)
  console.log(`  liquid YES share: ${pct(unique.yes.unlocked, liquidTotal)} (needs ≥ 80%) → ${liquidTotal > 0 && unique.yes.unlocked / liquidTotal >= 0.8 ? 'MET' : 'NOT MET'}`)

  fs.mkdirSync(OUT_DIR, { recursive: true })
  const prefix = `sip046-audit-${new Date().toISOString().slice(0, 10)}`
  console.log('')
  writeCsv(`${prefix}-all-votes.csv`, allVotes)
  writeCsv(`${prefix}-combined-deduped.csv`, dedupedVotes)
  writeCsv(`${prefix}-contract-votes.csv`, contract.results)
  writeCsv(`${prefix}-stx-dust-votes.csv`, dust.results)
  writeCsv(`${prefix}-btc-dust-votes.csv`, btc.results)
  fs.writeFileSync(path.join(OUT_DIR, `${prefix}-summary.json`), JSON.stringify({
    poll: POLL_TITLE, contract: CONTRACT_ID, btcTip, closed: btcTip > END_BLOCK,
    snapshot: { stacksBlock: SNAPSHOT_BLOCK, burnBlock: snapshotBlockInfo.burn_block_height, time: snapshotBlockInfo.block_time_iso },
    onChain, contract: cT, stxDust: tally(dust.results), btcDust: tally(btc.results),
    displayed, unique, multiChannel, crossCheckAllMatch: allMatch,
    rejected: contract.rejectedRows, dustExcluded: dust.excluded, anomalies: contract.anomalies,
  }, null, 2))

  console.log(`\n${allMatch ? '✓ Contract layer matches get-results exactly.' : '✗ CONTRACT LAYER MISMATCH — investigate.'} ${allVotes.length} votes, ${dedupedVotes.length} unique wallets.`)
  if (!allMatch || contract.anomalies.length) process.exitCode = 1
}

main().catch(err => { console.error('Audit failed:', err); process.exit(1) })
