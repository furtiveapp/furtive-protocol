import test from 'node:test'
import assert from 'node:assert/strict'
import { getEscrowContractAddress, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT } from '@spicenet-io/spiceflow-core'
import { type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { encodeAbiParameters, keccak256, pad, parseAbiParameters, toHex, type Address, type TransactionReceipt } from 'viem'
import { originalPayout, readDelivery, unfundedCancellation } from '../src/flow/delivery'

const token = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'
const payer = '0x2222222222222222222222222222222222222222'
const recipient = '0xabcd123400000000000000000000000000007777'
const other = '0x1111111111111111111111111111111111111111'
const escrow = getEscrowContractAddress(4663)
const hash = pad('0x01')
const blockHash = pad('0x02')
const withdrawalKey = pad('0x77', { dir: 'right' })
const gross = 24_998_844n
const net = 24_958_715n
const plan = { withdrawalKey, gross, net }

function receipt() {
  const transfer = (from: Address, to: Address, amount: bigint) => ({
    address: token, data: pad(toHex(amount)),
    topics: [keccak256(toHex('Transfer(address,address,uint256)')), pad(from), pad(to)],
  })
  const logs = [
    transfer(escrow, payer, gross),
    {
      address: escrow,
      topics: [keccak256(toHex('WithdrawalProcessed(bytes32,string,(bytes32,string,uint256,uint256,string,(address,address,uint256)[]))')), withdrawalKey, keccak256(toHex(payer))],
      data: encodeAbiParameters(parseAbiParameters('(bytes32,string,uint256,uint256,string,(address,address,uint256)[])'),
        [[withdrawalKey, payer, 0n, 100n, '', [[token, payer, gross]]]]),
    },
    transfer(payer, SPICE_GAS_FEE_RECIPIENT, 15_170n),
    transfer(payer, SPICE_PLATFORM_FEE_RECIPIENT, 24_959n),
    transfer(payer, recipient, net),
  ]
  const base = { blockNumber: 100n, blockHash, transactionHash: hash }
  return { ...base, status: 'success', logs: logs.map((l, logIndex) => ({ ...base, ...l, logIndex, removed: false })) } as TransactionReceipt
}

test('only the verified net transfer counts for this Furtive address', () => {
  const proof = receipt()
  assert.deepEqual(readDelivery(proof, hash, token, payer, recipient, plan), { amount: net, hash })
  assert.equal(readDelivery(proof, hash, token, payer, other), null)
  assert.throws(() => readDelivery(proof, hash, token, payer, other, plan))
  assert.throws(() => readDelivery(proof, hash, token, other, recipient, plan))
  assert.throws(() => readDelivery(proof, hash, token, payer, recipient, { ...plan, net: net + 1n }))
  assert.throws(() => readDelivery(proof, hash, token, payer, recipient, { ...plan, withdrawalKey: hash }))
})

test('rejects incomplete, reverted, duplicated, wrong-contract and unrelated receipts', () => {
  for (const change of [
    (p: TransactionReceipt) => { p.status = 'reverted' },
    (p: TransactionReceipt) => p.logs.splice(0, 1),
    (p: TransactionReceipt) => p.logs.pop(),
    (p: TransactionReceipt) => p.logs.push(p.logs[4]),
    (p: TransactionReceipt) => { p.logs[4].address = other },
    (p: TransactionReceipt) => { p.logs[4].removed = true },
    (p: TransactionReceipt) => { p.logs[1].address = other },
    (p: TransactionReceipt) => { p.logs[0].transactionHash = blockHash },
    (p: TransactionReceipt) => { p.logs[0].blockHash = hash },
  ]) {
    const proof = receipt()
    change(proof)
    assert.throws(() => readDelivery(proof, hash, token, payer, recipient))
  }
})

test('reopen uses the original destination step, retaining a hold after source payment or ambiguous broadcast', () => {
  const steps = [8453, 4321, 4663].map((chainId, index) => ({ chainId, index, status: 'error', transactionHash: null as string | null }))
  const action = { user: payer, autoContinue: true, actionId: 'first', intents: [{ steps }] } as AcceptedActionStatus
  assert.equal(originalPayout(action, payer), undefined)
  assert.equal(unfundedCancellation(action, 'unresolved'), false)
  assert.equal(unfundedCancellation(action, 'cancelled'), true)
  steps[0].transactionHash = blockHash
  assert.equal(unfundedCancellation(action, 'cancelled'), false)
  steps[0].status = 'success'
  steps[2].transactionHash = hash
  assert.equal(originalPayout(action, payer), hash)
  assert.throws(() => originalPayout(action, other))
  steps[2].chainId = 46630
  assert.throws(() => originalPayout(action, payer))
})
