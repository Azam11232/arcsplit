import { describe, expect, it, vi } from 'vitest'
import {
  defineChain,
  encodeAbiParameters,
  HttpRequestError,
  parseAbiItem,
  RpcRequestError,
  toEventSelector,
  TransactionReceiptNotFoundError,
} from 'viem'
import type { Address, Hash, Hex, PublicClient } from 'viem'
import { ARCSPLIT_MAINNET_LEGACY_ADDRESS, getArcNetwork } from './arcsplit'
import { ARCSPLIT_MAINNET_ANALYTICS_ADDRESS } from './arcsplitMainnetAddress'
import { calculateSplitAnalytics } from './analytics'
import {
  mergeOnchainAndLocalHistory,
  readLiveOnchainScanCache,
  readOnchainScanCache,
  scanOnchainDistributions,
  verifyDistributionReceipt,
  verifyHistoryDistributionReceipt,
} from './onchainAnalytics'
import type { SplitHistoryEntry } from './splitStorage'

const distributedEvent = parseAbiItem(
  'event Distributed(address indexed payer, uint256 totalAmount, uint256 recipientCount)',
)
const recipientPayoutEvent = parseAbiItem(
  'event RecipientPayout(address indexed recipient, uint256 amount)',
)
const payer = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address
const alice = '0x1111111111111111111111111111111111111111' as Address
const bob = '0x2222222222222222222222222222222222222222' as Address
const contract = '0x3333333333333333333333333333333333333333' as Address
const txHash = `0x${'a'.repeat(64)}` as Hash
const blockHash = `0x${'c'.repeat(64)}` as Hash
const timestamp = 1_760_000_000n

vi.setConfig({ testTimeout: 30_000 })

function createMemoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key) },
    setItem: (key, value) => { values.set(key, String(value)) },
  }
}

function topicsTuple(topics: readonly Hex[]): [Hex, ...Hex[]] {
  const [first, ...rest] = topics
  if (!first) throw new Error('Encoded test log has no event topic.')
  return [first, ...rest]
}

function encodedDistributedLog(
  address: Address,
  hash: Hash,
  blockNumber: bigint,
  args: { payer: Address; totalAmount: bigint; recipientCount: bigint },
  logIndex = 0,
) {
  return {
    address,
    blockNumber,
    blockHash,
    logIndex,
    transactionHash: hash,
    data: encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }],
      [args.totalAmount, args.recipientCount],
    ),
    topics: topicsTuple([
      toEventSelector(distributedEvent),
      encodeAbiParameters([{ type: 'address' }], [args.payer]),
    ]),
  }
}

function encodedPayoutLog(
  address: Address,
  hash: Hash,
  blockNumber: bigint,
  recipient: Address,
  amount: bigint,
  logIndex = 1,
) {
  return {
    address,
    blockNumber,
    logIndex,
    transactionHash: hash,
    data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
    topics: topicsTuple([
      toEventSelector(recipientPayoutEvent),
      encodeAbiParameters([{ type: 'address' }], [recipient]),
    ]),
  }
}

function fixtureEvent(address = contract, hash = txHash, blockNumber = 13n) {
  return encodedDistributedLog(address, hash, blockNumber, {
    payer,
    totalAmount: 1_500_000n,
    recipientCount: 2n,
  }, 3)
}

function fixtureReceipt(
  event = fixtureEvent(),
  options: {
    status?: 'success' | 'reverted'
    recipientTotal?: bigint
    from?: Address
    to?: Address
  } = {},
) {
  return {
    transactionHash: event.transactionHash!,
    blockNumber: event.blockNumber!,
    blockHash: event.blockHash!,
    status: options.status ?? 'success',
    from: options.from ?? payer,
    to: options.to ?? event.address,
    logs: [
      encodedPayoutLog(event.address, event.transactionHash!, event.blockNumber!, alice, 1_000_000n, 1),
      encodedPayoutLog(event.address, event.transactionHash!, event.blockNumber!, bob, options.recipientTotal ?? 500_000n, 2),
      event,
    ],
  }
}

function persistAnalyticsCache(
  storage: Storage,
  address: Address,
  records: Array<ReturnType<typeof verifyDistributionReceipt>>,
  payerAddress: Address = payer,
) {
  storage.setItem(
    `arcsplit:onchain-analytics:v3:5042:${address.toLowerCase()}:${payerAddress.toLowerCase()}`,
    JSON.stringify({
    version: 3,
    complete: true,
    chainId: 5042,
    contractAddress: address,
    payer: payerAddress,
    deploymentBlock: '10',
    scannedThroughBlock: '20',
    scannedThroughHash: blockHash,
    records: records.map((record) => ({ ...record, blockNumber: record.blockNumber.toString() })),
    }),
  )
}

describe('on-chain ArcSplit analytics', () => {
  it('creates a dedicated HTTP log client for transports with top-level type and URL', async () => {
    const rpcUrl = 'https://analytics-rpc.example.test'
    const address = '0x8888888888888888888888888888888888888888' as Address
    const chain = defineChain({
      id: 5042,
      name: 'Arc Mainnet',
      nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
      rpcUrls: { default: { http: ['https://fallback-rpc.example.test'] } },
    })
    const originalGetLogs = vi.fn(async () => [])
    const fetchRpc = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { id: string | number }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: [],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchRpc)
    const client = {
      chain,
      transport: { type: 'http', url: rpcUrl },
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs: originalGetLogs,
    } as unknown as PublicClient

    try {
      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: address,
        payer,
      })

      expect(result.records).toHaveLength(0)
      expect(fetchRpc).toHaveBeenCalledTimes(1)
      expect(new URL(String(fetchRpc.mock.calls[0]?.[0])).origin).toBe(rpcUrl)
      expect(originalGetLogs).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('discovers Mainnet candidates through the same-origin API and verifies receipt sender, target, and status', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xabababababababababababababababababababab' as Address
    const goodHash = `0x${'6'.repeat(64)}` as Hash
    const wrongSenderHash = `0x${'7'.repeat(64)}` as Hash
    const wrongTargetHash = `0x${'8'.repeat(64)}` as Hash
    const failedHash = `0x${'9'.repeat(64)}` as Hash
    const makeEvent = (hash: Hash) => encodedDistributedLog(
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      hash,
      13n,
      { payer: mainnetPayer, totalAmount: 1_500_000n, recipientCount: 2n },
      3,
    )
    const events = new Map([
      [goodHash, makeEvent(goodHash)],
      [wrongSenderHash, makeEvent(wrongSenderHash)],
      [wrongTargetHash, makeEvent(wrongTargetHash)],
      [failedHash, makeEvent(failedHash)],
    ])
    const receipts = new Map([
      [goodHash, fixtureReceipt(events.get(goodHash)!, { from: mainnetPayer })],
      [wrongSenderHash, fixtureReceipt(events.get(wrongSenderHash)!, {
        from: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Address,
      })],
      [wrongTargetHash, fixtureReceipt(events.get(wrongTargetHash)!, {
        from: mainnetPayer,
        to: contract,
      })],
      [failedHash, fixtureReceipt(events.get(failedHash)!, {
        from: mainnetPayer,
        status: 'reverted',
      })],
    ])
    const fetchApi = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({
      transactionHashes: [...events.keys()],
      checkpoint: goodHash,
      nextCursor: null,
    }), { status: 200 }))
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      const receipt = receipts.get(hash)
      if (!receipt) throw new Error('Unexpected transaction receipt.')
      return receipt
    })
    const client = {
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBlockNumber: vi.fn(),
      getBytecode: vi.fn(),
      getLogs: vi.fn(),
      getTransactionReceipt,
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      const result = await scanOnchainDistributions(client, options)

      expect(result.records).toHaveLength(1)
      expect(result.records[0]).toMatchObject({
        txHash: goodHash,
        verificationStatus: 'receipt-verified',
      })
      expect(result.records[0]?.payer.toLowerCase()).toBe(mainnetPayer.toLowerCase())
      expect(result.discoveryComplete).toBe(true)
      expect(result.discoveryCheckpoint).toBe(goodHash)
      expect(fetchApi.mock.calls[0]?.[0]).toContain('/api/zerion-transactions?')
      expect(getTransactionReceipt).toHaveBeenCalledTimes(4)
      expect(client.getLogs).not.toHaveBeenCalled()
      expect(client.getBlockNumber).not.toHaveBeenCalled()
      expect(client.getBytecode).not.toHaveBeenCalled()
      expect(readOnchainScanCache(options, storage).snapshot?.records).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('verifies 100 Mainnet transactions once, reuses their saved verification, and checks only two new hashes', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc' as Address
    const hashes = Array.from({ length: 100 }, (_, index) =>
      `0x${(index + 1).toString(16).padStart(64, '0')}` as Hash,
    )
    const newHashes = [
      `0x${'f'.repeat(63)}1` as Hash,
      `0x${'f'.repeat(63)}2` as Hash,
    ]
    let discoveredHashes = hashes
    const receipts = new Map<Hash, ReturnType<typeof fixtureReceipt>>()
    for (const hash of [...hashes, ...newHashes]) {
      const event = encodedDistributedLog(
        ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        hash,
        13n,
        { payer: mainnetPayer, totalAmount: 1_500_000n, recipientCount: 2n },
        3,
      )
      receipts.set(hash, fixtureReceipt(event, { from: mainnetPayer }))
    }
    const fetchApi = vi.fn(async () => new Response(JSON.stringify({
      transactionHashes: discoveredHashes,
      checkpoint: hashes[0],
      nextCursor: null,
    }), { status: 200 }))
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      const receipt = receipts.get(hash)
      if (!receipt) throw new Error('Unexpected transaction receipt.')
      return receipt
    })
    const client = {
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getTransactionReceipt,
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      const initial = await scanOnchainDistributions(client, options)
      expect(initial.records).toHaveLength(100)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(100)
      const savedCache = readOnchainScanCache(options, storage)
      expect(savedCache.verified).toBe(true)
      expect(savedCache.snapshot?.records[0]).toMatchObject({
        chainId: 5042,
        contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        txHash: hashes[0],
        status: 'success',
        blockNumber: 13n,
        verificationEvidence: {
          receiptStatus: 'success',
          transactionHash: hashes[0],
          blockNumber: '13',
          blockHash,
          blockTimestamp: timestamp.toString(),
          logs: expect.arrayContaining([
            expect.objectContaining({ address: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS, logIndex: 3 }),
          ]),
        },
      })

      vi.resetModules()
      const reloadedAnalytics = await import('./onchainAnalytics')
      const restored = await reloadedAnalytics.scanOnchainDistributions(client, options)
      expect(restored.records).toHaveLength(100)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(100)

      discoveredHashes = [...hashes, ...newHashes]
      const updated = await reloadedAnalytics.scanOnchainDistributions(client, options)
      expect(updated.records).toHaveLength(102)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(102)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resumes interrupted Mainnet candidate verification without rechecking completed hashes', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xbdbdbdbdbdbdbdbdbdbdbdbdbdbdbdbdbdbdbdbd' as Address
    const hashes = [`0x${'a'.repeat(63)}1` as Hash, `0x${'a'.repeat(63)}2` as Hash]
    const receipts = new Map<Hash, ReturnType<typeof fixtureReceipt>>()
    for (const hash of hashes) {
      const event = encodedDistributedLog(
        ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        hash,
        13n,
        { payer: mainnetPayer, totalAmount: 1_500_000n, recipientCount: 2n },
        3,
      )
      receipts.set(hash, fixtureReceipt(event, { from: mainnetPayer }))
    }
    let failSecondReceipt = true
    const receiptCalls = new Map<Hash, number>()
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      receiptCalls.set(hash, (receiptCalls.get(hash) ?? 0) + 1)
      if (hash === hashes[1] && failSecondReceipt) throw new Error('Receipt temporarily unavailable.')
      const receipt = receipts.get(hash)
      if (!receipt) throw new Error('Unexpected transaction receipt.')
      return receipt
    })
    const fetchApi = vi.fn(async () => new Response(JSON.stringify({
      transactionHashes: hashes,
      checkpoint: hashes[0],
      nextCursor: null,
    }), { status: 200 }))
    const client = {
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getTransactionReceipt,
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      await expect(scanOnchainDistributions(client, options)).rejects.toThrow()
      expect(receiptCalls.get(hashes[0])).toBe(1)

      failSecondReceipt = false
      vi.resetModules()
      const reloadedAnalytics = await import('./onchainAnalytics')
      const resumed = await reloadedAnalytics.scanOnchainDistributions(client, options)

      expect(resumed.records).toHaveLength(2)
      expect(receiptCalls.get(hashes[0])).toBe(1)
      expect(receiptCalls.get(hashes[1])).toBe(5)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('accepts a long third-page cursor and deduplicates hashes across three pages', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xafafafafafafafafafafafafafafafafafafafaf' as Address
    const hashes = [
      `0x${'d'.repeat(64)}`,
      `0x${'e'.repeat(64)}`,
      `0x${'f'.repeat(64)}`,
      `0x${'1'.repeat(64)}`,
    ] as Hash[]
    const events = new Map<Hash, ReturnType<typeof encodedDistributedLog>>()
    const receipts = new Map<Hash, ReturnType<typeof fixtureReceipt>>()
    hashes.forEach((hash, index) => {
      const event = encodedDistributedLog(
        ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        hash,
        13n + BigInt(index),
        { payer: mainnetPayer, totalAmount: 1_500_000n, recipientCount: 2n },
        3,
      )
      events.set(hash, event)
      receipts.set(hash, fixtureReceipt(event, { from: mainnetPayer }))
    })

    const secondCursor = `https://api.zerion.io/v1/wallets/${mainnetPayer}/transactions/?page%5Bafter%5D=page-2`
    const thirdCursor = `https://api.zerion.io/v1/wallets/${mainnetPayer}/transactions/?page%5Bafter%5D=${'x'.repeat(8_200)}&page%5Bsize%5D=50&filter%5Bchain_ids%5D=arc&filter%5Btrash%5D=only&currency=EUR`
    const pageResponse = (
      transactionHashes: Hash[],
      nextCursor: string | null,
    ) => new Response(JSON.stringify({
      transactionHashes,
      checkpoint: hashes[0],
      nextCursor,
    }), { status: 200 })
    const requestStartTimes: number[] = []
    const pages = [
      pageResponse([hashes[0]!, hashes[1]!], secondCursor),
      pageResponse([hashes[1]!, hashes[2]!], thirdCursor),
      pageResponse([hashes[0]!, hashes[2]!, hashes[3]!], null),
    ]
    const fetchApi = vi.fn<typeof fetch>(async () => {
      requestStartTimes.push(Date.now())
      const page = pages.shift()
      if (!page) throw new Error('Unexpected Zerion page request.')
      return page
    })
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      const receipt = receipts.get(hash)
      if (!receipt) throw new Error('Unexpected transaction receipt.')
      return receipt
    })
    const client = {
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getTransactionReceipt,
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      const firstScan = scanOnchainDistributions(client, options)
      const duplicateScan = scanOnchainDistributions(client, options)
      expect(duplicateScan).toBe(firstScan)
      const result = await firstScan
      const thirdRequest = new URL(String(fetchApi.mock.calls[2]?.[0]), 'https://app.example')

      expect(fetchApi).toHaveBeenCalledTimes(3)
      expect(requestStartTimes).toHaveLength(3)
      expect(requestStartTimes[1]! - requestStartTimes[0]!).toBeGreaterThanOrEqual(1_100)
      expect(requestStartTimes[2]! - requestStartTimes[1]!).toBeGreaterThanOrEqual(1_100)
      expect(thirdRequest.searchParams.get('cursor')).toBe(thirdCursor)
      expect(result.records.map((record) => record.txHash).sort()).toEqual([...hashes].sort())
      expect(getTransactionReceipt).toHaveBeenCalledTimes(hashes.length)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('recovers v3 verified records and uses the discovery checkpoint for incremental Mainnet refreshes', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xacacacacacacacacacacacacacacacacacacacac' as Address
    const oldHash = `0x${'a'.repeat(64)}` as Hash
    const newHash = `0x${'b'.repeat(64)}` as Hash
    const makeEvent = (hash: Hash) => encodedDistributedLog(
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      hash,
      hash === oldHash ? 13n : 14n,
      { payer: mainnetPayer, totalAmount: 1_500_000n, recipientCount: 2n },
      3,
    )
    const oldEvent = makeEvent(oldHash)
    const newEvent = makeEvent(newHash)
    const oldRecord = verifyDistributionReceipt(
      oldEvent,
      fixtureReceipt(oldEvent, { from: mainnetPayer }),
      { timestamp, hash: blockHash },
      mainnetPayer,
      {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    )
    persistAnalyticsCache(storage, ARCSPLIT_MAINNET_ANALYTICS_ADDRESS, [oldRecord], mainnetPayer)
    const cursor = `https://api.zerion.io/v1/wallets/${mainnetPayer}/transactions/?page%5BlastId%5D=${'x'.repeat(8_200)}`
    const fetchApi = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        transactionHashes: [oldHash, newHash],
        checkpoint: newHash,
        nextCursor: cursor,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        transactionHashes: [newHash],
        checkpoint: newHash,
        nextCursor: null,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        transactionHashes: [],
        checkpoint: newHash,
        nextCursor: cursor,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        transactionHashes: [],
        checkpoint: oldHash,
        nextCursor: null,
      }), { status: 200 }))
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      if (hash === oldHash) return fixtureReceipt(oldEvent, { from: mainnetPayer })
      if (hash === newHash) return fixtureReceipt(newEvent, { from: mainnetPayer })
      throw new Error('Unexpected transaction receipt.')
    })
    const client = {
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBlockNumber: vi.fn(),
      getBytecode: vi.fn(),
      getLogs: vi.fn(),
      getTransactionReceipt,
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      const firstRefresh = await scanOnchainDistributions(client, options)
      expect(firstRefresh.records.map((record) => record.txHash).sort()).toEqual([newHash, oldHash].sort())
      expect(firstRefresh.discoveryCheckpoint).toBe(newHash)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(2)
      expect(readOnchainScanCache(options, storage).snapshot?.records).toHaveLength(2)

      const secondRefresh = await scanOnchainDistributions(client, options)
      expect(secondRefresh.records).toHaveLength(2)
      expect(secondRefresh.discoveryCheckpoint).toBe(newHash)
      expect(fetchApi).toHaveBeenCalledTimes(4)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(2)
      expect(client.getLogs).not.toHaveBeenCalled()
      const incrementalRequest = new URL(String(fetchApi.mock.calls[2]?.[0]), 'https://app.example')
      const continuationRequest = new URL(String(fetchApi.mock.calls[3]?.[0]), 'https://app.example')
      expect(incrementalRequest.searchParams.get('checkpoint')).toBe(newHash)
      expect(continuationRequest.searchParams.get('checkpoint')).toBe(newHash)
      expect(continuationRequest.searchParams.get('cursor')).toBe(cursor)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not save a new Mainnet discovery checkpoint when candidate receipt verification fails', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xadadadadadadadadadadadadadadadadadadadad' as Address
    const candidateHash = `0x${'d'.repeat(64)}` as Hash
    const fetchApi = vi.fn(async () => new Response(JSON.stringify({
      transactionHashes: [candidateHash],
      checkpoint: candidateHash,
      nextCursor: null,
    }), { status: 200 }))
    const client = {
      getTransactionReceipt: vi.fn(async () => {
        throw new Error('malformed RPC receipt')
      }),
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      await expect(scanOnchainDistributions(client, options)).rejects.toThrow(/receipt/i)
      expect(readOnchainScanCache(options, storage).snapshot).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects a Mainnet receipt whose transaction hash differs from the discovered candidate', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeae' as Address
    const candidateHash = `0x${'d'.repeat(64)}` as Hash
    const returnedHash = `0x${'e'.repeat(64)}` as Hash
    const returnedEvent = encodedDistributedLog(
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      returnedHash,
      13n,
      { payer: mainnetPayer, totalAmount: 1_500_000n, recipientCount: 2n },
      3,
    )
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      transactionHashes: [candidateHash],
      checkpoint: candidateHash,
      nextCursor: null,
    }), { status: 200 })))
    const client = {
      getTransactionReceipt: vi.fn(async () =>
        fixtureReceipt(returnedEvent, { from: mainnetPayer })),
    } as unknown as PublicClient

    try {
      await expect(scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        payer: mainnetPayer,
      })).rejects.toThrow(/different transaction/i)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('accepts a successful receipt only when event payouts reconcile exactly', () => {
    const event = fixtureEvent()
    const record = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: contract },
    )

    expect(record).toMatchObject({
      chainId: 5042,
      networkName: 'Arc Mainnet',
      txHash,
      blockNumber: 13n,
      logIndex: 3,
      createdAt: Number(timestamp * 1_000n),
      totalRaw: '1500000',
      status: 'success',
      recipients: [
        { address: alice, amountRaw: '1000000' },
        { address: bob, amountRaw: '500000' },
      ],
    })
    expect(record.payer.toLowerCase()).toBe(payer.toLowerCase())

    expect(() => verifyDistributionReceipt(
      event,
      fixtureReceipt(event, { status: 'reverted' }),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: contract },
    )).toThrow(/successful receipt/i)
    expect(() => verifyDistributionReceipt(
      event,
      fixtureReceipt(event, { recipientTotal: 400_000n }),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: contract },
    )).toThrow(/reconcile/i)
    expect(() => verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: `0x${'d'.repeat(64)}` as Hash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: contract },
    )).toThrow(/canonical/i)
  })

  it('scans paginated logs, retries smaller ranges for RPC limits, and aggregates verified timestamps', async () => {
    const event = fixtureEvent(contract, txHash, 13n)
    const receipt = fixtureReceipt(event)
    const requests: Array<{ fromBlock: bigint; toBlock: bigint }> = []
    const client = {
      getBlockNumber: vi.fn(async () => 20n),
      getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 10n ? '0x6000' as Hex : '0x' as Hex),
      getLogs: vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        requests.push({ fromBlock, toBlock })
        if (toBlock - fromBlock > 2n) throw new Error('requested range too large')
        return fromBlock <= 13n && toBlock >= 13n ? [event] : []
      }),
      getTransactionReceipt: vi.fn(async () => receipt),
      getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
        timestamp: blockNumber === 10n ? 1_750_000_000n : timestamp,
        hash: blockHash,
      })),
    } as unknown as PublicClient
    const progress: Array<{ phase: string; blocksScanned: bigint }> = []

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: contract,
      payer,
      onProgress: (item) => progress.push({ phase: item.phase, blocksScanned: item.blocksScanned }),
    })

    expect(result.coverage).toEqual({
      deploymentBlock: 10n,
      deploymentTimestamp: 1_750_000_000_000,
      scannedThroughBlock: 20n,
      scannedThroughHash: blockHash,
    })
    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.txHash).toBe(txHash)
    expect(requests.length).toBeGreaterThan(1)
    expect(progress.some((item) => item.phase === 'verifying' && item.blocksScanned === 11n)).toBe(true)
    expect(progress.some((item) => item.phase === 'confirming')).toBe(true)
    expect(calculateSplitAnalytics(result.records).totalRaw).toBe(1_500_000n)
    expect(calculateSplitAnalytics(result.records).weekly[0]?.totalRaw).toBe(1_500_000n)
  })

  it('batches fresh receipt verification in bounded groups of four', async () => {
    const batchContract = '0x6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d' as Address
    const events = Array.from({ length: 8 }, (_, index) =>
      fixtureEvent(
        batchContract,
        `0x${(index + 1).toString(16).padStart(64, '0')}` as Hash,
        13n,
      ),
    )
    const receipts = new Map(events.map((event) => [
      event.transactionHash!.toLowerCase(),
      fixtureReceipt(event),
    ]))
    let activeReceipts = 0
    let maxActiveReceipts = 0
    let receiptBatches = 0
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      if (activeReceipts === 0) receiptBatches += 1
      activeReceipts += 1
      maxActiveReceipts = Math.max(maxActiveReceipts, activeReceipts)
      await Promise.resolve()
      activeReceipts -= 1
      const receipt = receipts.get(hash.toLowerCase())
      if (!receipt) throw new Error(`Unexpected receipt request ${hash}`)
      return receipt
    })
    const client = {
      getBlockNumber: vi.fn(async () => 20n),
      getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 10n ? '0x6000' as Hex : '0x' as Hex),
      getLogs: vi.fn(async () => events),
      getTransactionReceipt,
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: batchContract,
      payer,
    })

    expect(getTransactionReceipt).toHaveBeenCalledTimes(8)
    expect(maxActiveReceipts).toBe(4)
    expect(receiptBatches).toBe(2)
    expect(result.records).toHaveLength(8)
    expect(result.records.every((record) => record.verificationStatus === 'receipt-verified')).toBe(true)
  }, 15_000)

  it('retries receipts individually when the endpoint rejects JSON-RPC batches', async () => {
    const fallbackContract = '0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2' as Address
    const events = [
      fixtureEvent(fallbackContract, `0x${'3'.repeat(64)}`, 13n),
      fixtureEvent(fallbackContract, `0x${'4'.repeat(64)}`, 14n),
    ]
    const getTransactionReceipt = vi.fn(({ hash }: { hash: Hash }) => {
      if (getTransactionReceipt.mock.calls.length <= events.length) {
        return Promise.reject(new Error('JSON-RPC batch requests are not supported'))
      }
      const event = events.find((item) => item.transactionHash === hash)
      if (!event) throw new Error(`Unexpected receipt request ${hash}`)
      return Promise.resolve(fixtureReceipt(event))
    })
    const client = {
      getBlockNumber: vi.fn(() => Promise.resolve(20n)),
      getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
        Promise.resolve(blockNumber >= 10n ? '0x6000' : '0x')),
      getLogs: vi.fn(() => Promise.resolve(events)),
      getTransactionReceipt,
      getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: fallbackContract,
      payer,
    })

    expect(getTransactionReceipt).toHaveBeenCalledTimes(4)
    expect(result.records).toHaveLength(2)
  })

  it('keeps Testnet fresh receipt requests under the shared scheduler', async () => {
    const testnetContract = '0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1' as Address
    const events = [
      fixtureEvent(testnetContract, `0x${'1'.repeat(64)}`, 13n),
      fixtureEvent(testnetContract, `0x${'2'.repeat(64)}`, 14n),
    ]
    let activeReceipts = 0
    let maxActiveReceipts = 0
    const getTransactionReceipt = vi.fn(({ hash }: { hash: Hash }) => {
      activeReceipts += 1
      maxActiveReceipts = Math.max(maxActiveReceipts, activeReceipts)
      const event = events.find((item) => item.transactionHash === hash)
      if (!event) return Promise.reject(new Error(`Unexpected receipt request ${hash}`))
      return Promise.resolve().then(() => {
        activeReceipts -= 1
        return fixtureReceipt(event)
      })
    })
    const client = {
      getBlockNumber: vi.fn(() => Promise.resolve(20n)),
      getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
        Promise.resolve(blockNumber >= 10n ? '0x6000' : '0x')),
      getLogs: vi.fn(() => Promise.resolve(events)),
      getTransactionReceipt,
      getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042002,
      networkName: 'Arc Testnet',
      contractAddress: testnetContract,
      payer,
    })

    expect(getTransactionReceipt).toHaveBeenCalledTimes(2)
    expect(maxActiveReceipts).toBe(1)
    expect(result.records).toHaveLength(2)
  })

  it('reuses a v3 checkpoint and safely falls back for an oversized cached range', async () => {
    const rangeContract = '0x7878787878787878787878787878787878787878' as Address
    const storage = createMemoryStorage()
    vi.stubGlobal('localStorage', storage)
    const event = fixtureEvent(rangeContract)
    const verifiedRecord = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: rangeContract },
    )
    let latestBlock = 33_400_717n
    const requests: Array<{ fromBlock: bigint; toBlock: bigint }> = []
    const client = {
      getBlockNumber: vi.fn(() => Promise.resolve(latestBlock)),
      getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
        Promise.resolve(blockNumber >= 10n ? '0x6000' as Hex : '0x')),
      getTransactionReceipt: vi.fn(() => Promise.resolve(fixtureReceipt(event))),
      getLogs: vi.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        requests.push({ fromBlock, toBlock })
        if (toBlock - fromBlock + 1n > 1_000n) {
          return Promise.reject(new Error('Request exceeds defined limit'))
        }
        return Promise.resolve([])
      }),
    } as unknown as PublicClient

    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: rangeContract,
      payer,
    }
    persistAnalyticsCache(storage, rangeContract, [verifiedRecord])
    const cacheKey = `arcsplit:onchain-analytics:v3:5042:${rangeContract}:${payer}`
    const parsedCache: unknown = JSON.parse(storage.getItem(cacheKey) ?? '{}')
    if (typeof parsedCache !== 'object' || parsedCache === null) {
      throw new Error('Expected the stored analytics cache to be an object.')
    }
    const cached = parsedCache as Record<string, unknown>
    cached.scannedThroughBlock = '33390717'
    cached.adaptiveBlockRange = '10000'
    storage.setItem(cacheKey, JSON.stringify(cached))

    try {
      const cachedSnapshot = readOnchainScanCache(options, storage).snapshot
      expect(cachedSnapshot?.coverage.scannedThroughBlock).toBe(33_390_717n)
      expect(cachedSnapshot?.adaptiveBlockRange).toBe(1_000n)
      expect(cachedSnapshot?.records).toHaveLength(1)

      const result = await scanOnchainDistributions(client, options)

      expect(requests.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, index) => ({
        fromBlock: 33_390_718n + BigInt(index * 1_000),
        toBlock: 33_391_717n + BigInt(index * 1_000),
      })))
      expect(requests.every((range) => range.toBlock - range.fromBlock + 1n <= 1_000n)).toBe(true)
      expect(result.coverage.scannedThroughBlock).toBe(33_400_717n)
      expect(result.adaptiveBlockRange).toBe(1_000n)
      expect(result.records).toEqual([
        expect.objectContaining({ txHash, verificationStatus: 'receipt-verified' }),
      ])
      expect(readOnchainScanCache(options, storage).snapshot).toMatchObject({
        coverage: { scannedThroughBlock: 33_400_717n },
        adaptiveBlockRange: 1_000n,
      })
      expect(JSON.parse(storage.getItem(cacheKey) ?? '{}')).toMatchObject({
        version: 3,
        adaptiveBlockRange: '1000',
      })

      latestBlock = 33_401_717n
      const extended = await scanOnchainDistributions(client, options)

      expect(requests[requests.length - 1]).toEqual({
        fromBlock: 33_400_718n,
        toBlock: 33_401_717n,
      })
      expect(requests.every((range) => range.toBlock - range.fromBlock + 1n <= 1_000n)).toBe(true)
      expect(extended.coverage.scannedThroughBlock).toBe(33_401_717n)
      expect(extended.adaptiveBlockRange).toBe(1_000n)
      expect(extended.records).toEqual([
        expect.objectContaining({ txHash, verificationStatus: 'receipt-verified' }),
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('persists each successful reduced range and resumes from that checkpoint after its sibling fails', async () => {
    const storage = createMemoryStorage()
    const recoveryContract = '0x7979797979797979797979797979797979797979' as Address
    vi.stubGlobal('localStorage', storage)
    let failUpperRange = true
    const requests: Array<{ fromBlock: bigint; toBlock: bigint }> = []
    const client = {
      getBlockNumber: vi.fn(() => Promise.resolve(999n)),
      getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(() => Promise.resolve('0x6000')),
      getLogs: vi.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        requests.push({ fromBlock, toBlock })
        if (fromBlock === 0n && toBlock === 999n) {
          return Promise.reject(new Error('Request exceeds defined limit'))
        }
        if (failUpperRange && fromBlock === 500n && toBlock === 999n) {
          return Promise.reject(new Error('RPC unavailable'))
        }
        return Promise.resolve([])
      }),
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: recoveryContract,
      payer,
    }

    try {
      await expect(scanOnchainDistributions(client, options))
        .rejects.toThrow(/could not scan ArcSplit event logs/i)
      expect(readOnchainScanCache(options, storage).snapshot?.coverage.scannedThroughBlock).toBe(499n)

      failUpperRange = false
      const resumed = await scanOnchainDistributions(client, options)

      expect(requests[requests.length - 1]).toEqual({ fromBlock: 500n, toBlock: 999n })
      expect(resumed.coverage.scannedThroughBlock).toBe(999n)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('deduplicates cached receipt and block lookups and skips completed ranges on repeat scans', async () => {
    const storage = createMemoryStorage()
    const repeatedContract = '0x6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a' as Address
    const sharedHash = `0x${'9'.repeat(64)}` as Hash
    const first = encodedDistributedLog(repeatedContract, sharedHash, 13n, {
      payer,
      totalAmount: 1_500_000n,
      recipientCount: 2n,
    }, 2)
    const second = encodedDistributedLog(repeatedContract, sharedHash, 13n, {
      payer,
      totalAmount: 2_000_000n,
      recipientCount: 2n,
    }, 5)
    const receipt = {
      transactionHash: sharedHash,
      blockNumber: 13n,
      blockHash,
      status: 'success' as const,
      from: payer,
      to: repeatedContract,
      logs: [
        encodedPayoutLog(repeatedContract, sharedHash, 13n, alice, 1_000_000n, 0),
        encodedPayoutLog(repeatedContract, sharedHash, 13n, bob, 500_000n, 1),
        first,
        encodedPayoutLog(repeatedContract, sharedHash, 13n, alice, 1_000_000n, 3),
        encodedPayoutLog(repeatedContract, sharedHash, 13n, bob, 1_000_000n, 4),
        second,
      ],
    }
    const context = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: repeatedContract,
    }
    const cachedRecords = [first, second].map((event) =>
      verifyDistributionReceipt(event, receipt, { timestamp, hash: blockHash }, payer, context),
    )
    persistAnalyticsCache(storage, repeatedContract, cachedRecords)
    vi.stubGlobal('localStorage', storage)
    const blockReads: bigint[] = []
    const client = {
      getBlockNumber: vi.fn(async () => 25n),
      getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => {
        blockReads.push(blockNumber)
        return { timestamp, hash: blockHash }
      }),
      getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 10n ? '0x6000' as Hex : '0x' as Hex),
      getTransactionReceipt: vi.fn(async () => receipt),
      getLogs: vi.fn(async () => []),
    } as unknown as PublicClient
    const options = { ...context, payer }

    try {
      const firstScan = await scanOnchainDistributions(client, options)
      const repeatedScan = await scanOnchainDistributions(client, options)

      expect(firstScan.records).toHaveLength(2)
      expect(repeatedScan.records).toHaveLength(2)
      expect(client.getTransactionReceipt).toHaveBeenCalledOnce()
      expect(blockReads.filter((blockNumber) => blockNumber === 13n)).toHaveLength(1)
      expect(client.getLogs).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('batches receipt revalidation for a 16-record persisted snapshot', async () => {
    const storage = createMemoryStorage()
    const performanceContract = '0x6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c' as Address
    const context = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: performanceContract,
    }
    const receipts = new Map<string, ReturnType<typeof fixtureReceipt>>()
    const records = Array.from({ length: 16 }, (_, index) => {
      const hash = `0x${(index + 1).toString(16).padStart(64, '0')}` as Hash
      const event = fixtureEvent(performanceContract, hash, BigInt(11 + index))
      const receipt = fixtureReceipt(event)
      receipts.set(hash.toLowerCase(), receipt)
      return verifyDistributionReceipt(
        event,
        receipt,
        { timestamp, hash: blockHash },
        payer,
        context,
      )
    })
    persistAnalyticsCache(storage, performanceContract, records)
    const cacheKey = `arcsplit:onchain-analytics:v3:5042:${performanceContract}:${payer}`
    const cache = JSON.parse(storage.getItem(cacheKey) ?? '{}')
    cache.scannedThroughBlock = '30'
    storage.setItem(cacheKey, JSON.stringify(cache))
    vi.stubGlobal('localStorage', storage)
    expect(readOnchainScanCache({ ...context, payer }).snapshot?.records).toHaveLength(16)

    let activeReceipts = 0
    let maxActiveReceipts = 0
    let receiptBatches = 0
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: Hash }) => {
      if (activeReceipts === 0) receiptBatches += 1
      activeReceipts += 1
      maxActiveReceipts = Math.max(maxActiveReceipts, activeReceipts)
      await Promise.resolve()
      activeReceipts -= 1
      const receipt = receipts.get(hash.toLowerCase())
      if (!receipt) throw new Error(`Unexpected receipt request ${hash}`)
      return receipt
    })
    const client = {
      getBlockNumber: vi.fn(async () => 30n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 10n ? '0x6000' as Hex : '0x' as Hex),
      getLogs: vi.fn(async () => []),
      getTransactionReceipt,
    } as unknown as PublicClient

    try {
      const result = await scanOnchainDistributions(client, { ...context, payer })

      expect(getTransactionReceipt).toHaveBeenCalledTimes(16)
      expect(maxActiveReceipts).toBe(4)
      expect(receiptBatches).toBe(4)
      expect(result.records).toHaveLength(16)
      expect(result.records.every((record) => record.verificationStatus === 'receipt-verified')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  }, 20_000)

  it('shares an in-flight scan for the same wallet, network, and contract', async () => {
    const sharedContract = '0x6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b' as Address
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs: vi.fn(async () => []),
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: sharedContract,
      payer,
    }

    const first = scanOnchainDistributions(client, options)
    const second = scanOnchainDistributions(client, options)

    expect(second).toBe(first)
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toBe(secondResult)
    expect(client.getBlockNumber).toHaveBeenCalledOnce()
    expect(client.getLogs).toHaveBeenCalledOnce()
  })

  it('keeps separate distributions emitted in one transaction and aggregates each event once', async () => {
    const multiCallContract = '0x7777777777777777777777777777777777777777' as Address
    const sharedHash = `0x${'c'.repeat(64)}` as Hash
    const first = encodedDistributedLog(multiCallContract, sharedHash, 13n, {
      payer,
      totalAmount: 1_500_000n,
      recipientCount: 2n,
    }, 3)
    const second = encodedDistributedLog(multiCallContract, sharedHash, 13n, {
      payer,
      totalAmount: 700_000n,
      recipientCount: 1n,
    }, 5)
    const receipt = {
      transactionHash: sharedHash,
      blockNumber: 13n,
      blockHash,
      status: 'success' as const,
      to: '0x8888888888888888888888888888888888888888' as Address,
      logs: [
        encodedPayoutLog(multiCallContract, sharedHash, 13n, alice, 1_000_000n, 1),
        encodedPayoutLog(multiCallContract, sharedHash, 13n, bob, 500_000n, 2),
        first,
        encodedPayoutLog(multiCallContract, sharedHash, 13n, alice, 700_000n, 4),
        second,
      ],
    }
    const client = {
      getBlockNumber: vi.fn(async () => 20n),
      getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 10n ? '0x6000' as Hex : '0x' as Hex),
      getLogs: vi.fn(async () => [first, second]),
      getTransactionReceipt: vi.fn(async () => receipt),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: multiCallContract,
      payer,
    })

    expect(result.records.map((record) => [record.logIndex, record.totalRaw])).toEqual([
      [3, '1500000'],
      [5, '700000'],
    ])
    expect(calculateSplitAnalytics(result.records).totalRaw).toBe(2_200_000n)
    expect(result.records.map((record) => record.id)).toHaveLength(2)
    expect(client.getTransactionReceipt).toHaveBeenCalledOnce()
  })

  it('does not expose local records as on-chain analytics and deduplicates matching hashes', () => {
    const event = fixtureEvent()
    const onchain = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: contract },
    )
    const local: SplitHistoryEntry[] = [
      {
        id: 'matching',
        txHash,
        chainId: 5042,
        status: 'success',
        contractAddress: contract,
        mode: 'fixed',
        totalRaw: '1500000',
        recipients: [{ address: alice, amountRaw: '1500000' }],
        createdAt: 1,
      },
      {
        id: 'local-only',
        txHash: `0x${'b'.repeat(64)}`,
        chainId: 5042,
        status: 'failed',
        mode: 'fixed',
        totalRaw: '9000000',
        recipients: [{ address: bob, amountRaw: '9000000' }],
        createdAt: 2,
      },
    ]

    const merged = mergeOnchainAndLocalHistory([onchain], local, 'Arc Mainnet')
    expect(merged.records).toHaveLength(2)
    expect(merged.records.find((record) => record.source === 'on-chain')).toMatchObject({
      totalRaw: '1500000',
      alsoSavedLocally: true,
    })
    expect(merged.localOnly).toHaveLength(1)
    expect(merged.localOnly[0]).toMatchObject({
      id: 'local-only',
      status: 'failed',
      source: 'local',
    })
    expect(calculateSplitAnalytics([onchain]).totalRaw).toBe(1_500_000n)
  })

  it('isolates cached checkpoints by chain, contract, and wallet and discards malformed records', () => {
    const storage = createMemoryStorage()
    const event = fixtureEvent()
    const verified = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: contract },
    )
    const key = `arcsplit:onchain-analytics:v3:5042:${contract}:${payer}`
    storage.setItem(key, JSON.stringify({
      version: 3,
      complete: true,
      recordsPreviouslyReceiptVerified: true,
      chainId: 5042,
      contractAddress: contract,
      payer,
      deploymentBlock: '10',
      scannedThroughBlock: '20',
      scannedThroughHash: blockHash,
      records: [{ ...verified, blockNumber: verified.blockNumber.toString() }],
    }))

    const cached = readOnchainScanCache({
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: contract,
      payer,
    }, storage)
    expect(cached.snapshot?.records).toHaveLength(1)
    expect(cached.snapshot?.records[0]?.verificationStatus).toBe('unverified')
    expect(cached.snapshot).not.toHaveProperty('cacheProvenance')
    expect(readOnchainScanCache({
      chainId: 5042002,
      networkName: 'Arc Testnet',
      contractAddress: contract,
      payer,
    }, storage).snapshot).toBeUndefined()
    expect(readOnchainScanCache({
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: contract,
      payer: alice,
    }, storage).snapshot).toBeUndefined()

    storage.setItem(key, JSON.stringify({
      version: 3,
      complete: true,
      recordsPreviouslyReceiptVerified: true,
      chainId: 5042,
      contractAddress: contract,
      payer,
      deploymentBlock: '10',
      scannedThroughBlock: '20',
      scannedThroughHash: blockHash,
      records: [{ ...verified, blockNumber: '13', verificationStatus: 'unverified' }],
    }))
    const cachedUnverified = readOnchainScanCache({
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: contract,
      payer,
    }, storage)
    expect(cachedUnverified.snapshot?.records).toHaveLength(1)
    expect(cachedUnverified.snapshot?.records[0]?.verificationStatus).toBe('unverified')

    for (const provenanceMarker of [true, false]) {
      storage.setItem(key, JSON.stringify({
        version: 3,
        complete: true,
        recordsPreviouslyReceiptVerified: provenanceMarker,
        chainId: 5042,
        contractAddress: contract,
        payer,
        deploymentBlock: '10',
        scannedThroughBlock: '20',
        scannedThroughHash: blockHash,
        records: [{
          ...verified,
          blockNumber: verified.blockNumber.toString(),
          totalRaw: '2000000',
        }],
      }))
      const invalidCachedRecord = readOnchainScanCache({
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: contract,
        payer,
      }, storage)
      expect(invalidCachedRecord.snapshot).toBeUndefined()
      expect(invalidCachedRecord.warning).toMatch(/invalid/i)
    }

    for (const provenanceMarker of [true, false]) {
      storage.setItem(key, JSON.stringify({
        version: 3,
        complete: true,
        recordsPreviouslyReceiptVerified: provenanceMarker,
        chainId: 5042,
        contractAddress: contract,
        payer,
        deploymentBlock: '10',
        scannedThroughBlock: '20',
        scannedThroughHash: blockHash,
        records: [{
          ...verified,
          blockNumber: verified.blockNumber.toString(),
          totalRaw: '2000000',
          recipients: [
            { address: alice, amountRaw: '1500000' },
            { address: bob, amountRaw: '500000' },
          ],
        }],
      }))
      const manipulatedCache = readOnchainScanCache({
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: contract,
        payer,
      }, storage)
      expect(manipulatedCache.snapshot?.records[0]?.totalRaw).toBe('2000000')
      expect(manipulatedCache.snapshot?.records[0]?.verificationStatus).toBe('unverified')
      expect(manipulatedCache.snapshot).not.toHaveProperty('cacheProvenance')
    }

    storage.setItem(key, JSON.stringify({
      version: 3,
      complete: true,
      chainId: 5042,
      contractAddress: contract,
      payer,
      deploymentBlock: '10',
      scannedThroughBlock: '20',
      scannedThroughHash: blockHash,
      records: [{ ...verified, blockNumber: verified.blockNumber.toString() }],
    }))
    const cachedWithoutMarker = readOnchainScanCache({
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: contract,
      payer,
    }, storage)
    expect(cachedWithoutMarker.snapshot?.records).toHaveLength(1)
    expect(cachedWithoutMarker.snapshot?.records[0]?.verificationStatus).toBe('unverified')
  })

  it('resumes a persisted checkpoint only after validating deployment and cached receipts', async () => {
    const storage = createMemoryStorage()
    const incrementalContract = '0x6666666666666666666666666666666666666666' as Address
    vi.stubGlobal('localStorage', storage)
    try {
      const event = fixtureEvent(incrementalContract)
      const verified = verifyDistributionReceipt(
        event,
        fixtureReceipt(event),
        { timestamp, hash: blockHash },
        payer,
        { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: incrementalContract },
      )
      storage.setItem(`arcsplit:onchain-analytics:v3:5042:${incrementalContract}:${payer}`, JSON.stringify({
        version: 3,
        complete: true,
        recordsPreviouslyReceiptVerified: true,
        chainId: 5042,
        contractAddress: incrementalContract,
        payer,
        deploymentBlock: '10',
        scannedThroughBlock: '20',
        scannedThroughHash: blockHash,
        records: [{ ...verified, blockNumber: verified.blockNumber.toString() }],
      }))
      const latestHash = `0x${'d'.repeat(64)}` as Hash
      const client = {
        getBlockNumber: vi.fn(async () => 25n),
        getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
          timestamp,
          hash: [10n, 13n, 20n].includes(blockNumber) ? blockHash : latestHash,
        })),
        getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber >= 10n ? '0x6000' as Hex : '0x'),
        getTransactionReceipt: vi.fn(async () => fixtureReceipt(event)),
        getLogs: vi.fn(async (parameters: { fromBlock: bigint; toBlock: bigint }) => {
          expect(parameters).toMatchObject({ fromBlock: 21n, toBlock: 25n })
          return []
        }),
      } as unknown as PublicClient

      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: incrementalContract,
        payer,
      })

      expect(client.getBytecode).toHaveBeenCalled()
      expect(client.getTransactionReceipt).toHaveBeenCalledOnce()
      expect(client.getLogs).toHaveBeenCalledOnce()
      expect(result.records).toHaveLength(1)
      expect(result.coverage).toEqual({
        deploymentBlock: 10n,
        deploymentTimestamp: Number(timestamp) * 1_000,
        scannedThroughBlock: 25n,
        scannedThroughHash: latestHash,
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports cached receipt progress per record and transitions to event scanning', async () => {
    const storage = createMemoryStorage()
    const progressContract = '0x6767676767676767676767676767676767676767' as Address
    const secondTxHash: Hash = `0x${'b'.repeat(64)}`
    const latestHash = `0x${'d'.repeat(64)}`
    vi.stubGlobal('localStorage', storage)
    try {
      const events = [
        fixtureEvent(progressContract, txHash, 13n),
        fixtureEvent(progressContract, secondTxHash, 15n),
      ]
      const records = events.map((event) => verifyDistributionReceipt(
        event,
        fixtureReceipt(event),
        { timestamp, hash: blockHash },
        payer,
        { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: progressContract },
      ))
      persistAnalyticsCache(storage, progressContract, records)

      let releaseSecondBlock: ((block: { timestamp: bigint; hash: Hash }) => void) | undefined
      const secondBlockRequest = new Promise<{ timestamp: bigint; hash: Hash }>((resolve) => {
        releaseSecondBlock = resolve
      })
      let reportFirstVerified: (() => void) | undefined
      const firstVerified = new Promise<void>((resolve) => {
        reportFirstVerified = resolve
      })
      const progress: Array<{
        phase: string
        fromBlock?: bigint
        receiptsChecked: number
        totalReceipts: number
      }> = []
      const client = {
        getBlockNumber: vi.fn(() => Promise.resolve(25n)),
        getBlock: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber === 15n
            ? secondBlockRequest
            : Promise.resolve({
            timestamp,
            hash: blockNumber === 25n ? latestHash : blockHash,
            })),
        getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
          Promise.resolve(blockNumber >= 10n ? '0x6000' : '0x')),
        getTransactionReceipt: vi.fn(({ hash }: { hash: Hash }) =>
          Promise.resolve(fixtureReceipt(events.find((event) => event.transactionHash === hash)))),
        getLogs: vi.fn(() => Promise.resolve([])),
      } as unknown as PublicClient

      const scan = scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: progressContract,
        payer,
        onProgress: (item) => {
          progress.push({
            phase: item.phase,
            ...(item.fromBlock === undefined ? {} : { fromBlock: item.fromBlock }),
            receiptsChecked: item.receiptsChecked,
            totalReceipts: item.totalReceipts,
          })
          if (item.phase === 'revalidating' && item.receiptsChecked === 1) {
            reportFirstVerified?.()
          }
        },
      })

      await firstVerified
      expect(progress).toContainEqual({
        phase: 'revalidating',
        receiptsChecked: 1,
        totalReceipts: 2,
      })
      expect(progress).not.toContainEqual(expect.objectContaining({
        phase: 'revalidating',
        receiptsChecked: 2,
        totalReceipts: 2,
      }))

      if (!releaseSecondBlock) throw new Error('Second cached block verification did not start.')
      releaseSecondBlock({ timestamp, hash: blockHash })
      await scan

      expect(progress.filter((item) => item.phase === 'revalidating')
        .map((item) => item.receiptsChecked)).toEqual([0, 1, 2])
      const completedRevalidationIndex = progress.findIndex((item) =>
        item.phase === 'revalidating' && item.receiptsChecked === 2)
      expect(progress.slice(completedRevalidationIndex + 1)).toContainEqual(expect.objectContaining({
        phase: 'scanning',
        fromBlock: 21n,
      }))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('preserves verified cached records when another receipt cannot be revalidated', async () => {
    const storage = createMemoryStorage()
    const failureContract = '0x6868686868686868686868686868686868686868' as Address
    const failedEvent = fixtureEvent(failureContract)
    const preservedHash = `0x${'b'.repeat(64)}` as Hash
    const preservedEvent = fixtureEvent(failureContract, preservedHash, 14n)
    vi.stubGlobal('localStorage', storage)
    try {
      const cachedRecords = [failedEvent, preservedEvent].map((event) => verifyDistributionReceipt(
        event,
        fixtureReceipt(event),
        { timestamp, hash: blockHash },
        payer,
        { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: failureContract },
      ))
      persistAnalyticsCache(storage, failureContract, cachedRecords)
      const progress: Array<{ phase: string; receiptsChecked: number; totalReceipts: number }> = []
      const client = {
        getBlockNumber: vi.fn(() => Promise.resolve(25n)),
        getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
        getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
          Promise.resolve(blockNumber >= 10n ? '0x6000' : '0x')),
        getTransactionReceipt: vi.fn(({ hash }: { hash: Hash }) => hash === preservedHash
          ? Promise.resolve(fixtureReceipt(preservedEvent))
          : Promise.reject(new Error('malformed receipt response'))),
        getLogs: vi.fn(() => Promise.resolve([])),
      } as unknown as PublicClient

      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: failureContract,
        payer,
        onProgress: (item) => progress.push({
          phase: item.phase,
          receiptsChecked: item.receiptsChecked,
          totalReceipts: item.totalReceipts,
        }),
      })

      expect(progress).toContainEqual({
        phase: 'revalidating',
        receiptsChecked: 0,
        totalReceipts: 2,
      })
      expect(result.records.map((record) => record.txHash)).toEqual([preservedHash])
      expect(result.unverifiedReceipts).toEqual([expect.objectContaining({
        txHash,
        message: expect.stringContaining('malformed receipt response'),
      })])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retries a transient receipt-not-found response and verifies the cached record when it appears', async () => {
    const storage = createMemoryStorage()
    const recoveryContract = '0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1' as Address
    const event = fixtureEvent(recoveryContract)
    const verified = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: recoveryContract },
    )
    vi.stubGlobal('localStorage', storage)
    try {
      persistAnalyticsCache(storage, recoveryContract, [verified])
      expect(readOnchainScanCache({
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: recoveryContract,
        payer,
      }, storage).snapshot?.records).toHaveLength(1)
      const getTransactionReceipt = vi.fn()
        .mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash: txHash }))
        .mockResolvedValue(fixtureReceipt(event))
      const latestHash = `0x${'d'.repeat(64)}` as Hash
      const client = {
        getBlockNumber: vi.fn(async () => 25n),
        getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
          timestamp,
          hash: blockNumber === 25n ? latestHash : blockHash,
        })),
        getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber >= 10n ? '0x6000' as Hex : '0x'),
        getTransactionReceipt,
        getLogs: vi.fn(async () => []),
      } as unknown as PublicClient

      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: recoveryContract,
        payer,
      })

      expect(getTransactionReceipt).toHaveBeenCalledTimes(2)
      expect(result.records).toHaveLength(1)
      expect(result.records[0]).toMatchObject({
        txHash,
        verificationStatus: 'receipt-verified',
      })
      expect(JSON.parse(storage.getItem(
        `arcsplit:onchain-analytics:v3:5042:${recoveryContract}:${payer}`,
      ) ?? '{}').receiptRetryStates).toEqual({})
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('persists a receipt retry cooldown and avoids repeating a missing receipt on the next visit', async () => {
    const storage = createMemoryStorage()
    const missingContract = '0x6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e' as Address
    const event = fixtureEvent(missingContract)
    const verified = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: missingContract },
    )
    vi.stubGlobal('localStorage', storage)
    try {
      persistAnalyticsCache(storage, missingContract, [verified])
      const getTransactionReceipt = vi.fn(
        () => Promise.reject(new TransactionReceiptNotFoundError({ hash: txHash })),
      )
      const latestHash = `0x${'d'.repeat(64)}` as Hash
      const client = {
        getBlockNumber: vi.fn(async () => 25n),
        getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
          timestamp,
          hash: blockNumber === 25n ? latestHash : blockHash,
        })),
        getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber >= 10n ? '0x6000' as Hex : '0x'),
        getTransactionReceipt,
        getLogs: vi.fn(async () => []),
      } as unknown as PublicClient
      const options = {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: missingContract,
        payer,
      }

      const firstScan = await scanOnchainDistributions(client, options)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(4)
      expect(firstScan.records).toEqual([])
      expect(firstScan.unverifiedReceipts).toEqual([expect.objectContaining({
        txHash,
        message: expect.stringContaining('Transaction receipt'),
      })])

      const cacheKey = `arcsplit:onchain-analytics:v3:5042:${missingContract}:${payer}`
      const persisted = JSON.parse(storage.getItem(cacheKey) ?? '{}')
      expect(persisted.receiptRetryStates[txHash]).toMatchObject({ attempts: 1 })
      expect(persisted.receiptRetryStates[txHash].retryAfter).toBeGreaterThan(Date.now())

      const secondScan = await scanOnchainDistributions(client, options)
      expect(getTransactionReceipt).toHaveBeenCalledTimes(4)
      expect(secondScan.records).toEqual([])
      expect(secondScan.unverifiedReceipts).toEqual([expect.objectContaining({
        txHash,
        message: expect.stringContaining('cooling down'),
      })])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('counts one cooldown attempt when multiple events share an unavailable receipt', async () => {
    const storage = createMemoryStorage()
    const missingContract = '0x6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c' as Address
    const firstEvent = fixtureEvent(missingContract)
    const secondEvent = encodedDistributedLog(missingContract, txHash, 13n, {
      payer,
      totalAmount: 900_000n,
      recipientCount: 1n,
    }, 6)
    vi.stubGlobal('localStorage', storage)
    try {
      const getTransactionReceipt = vi.fn(
        () => Promise.reject(new TransactionReceiptNotFoundError({ hash: txHash })),
      )
      const client = {
        getBlockNumber: vi.fn(async () => 25n),
        getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
        getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber >= 10n ? '0x6000' as Hex : '0x'),
        getTransactionReceipt,
        getLogs: vi.fn(async () => [firstEvent, secondEvent]),
      } as unknown as PublicClient

      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: missingContract,
        payer,
      })

      expect(result.pendingReceipts).toHaveLength(2)
      const cacheKey = `arcsplit:onchain-analytics:v3:5042:${missingContract}:${payer}`
      const persisted = JSON.parse(storage.getItem(cacheKey) ?? '{}')
      expect(persisted.receiptRetryStates[txHash].attempts).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('skips cached receipt revalidation progress for an empty cache', async () => {
    const storage = createMemoryStorage()
    const emptyContract = '0x6969696969696969696969696969696969696969' as Address
    const latestHash = `0x${'d'.repeat(64)}`
    vi.stubGlobal('localStorage', storage)
    try {
      persistAnalyticsCache(storage, emptyContract, [])
      const progress: Array<{ phase: string; totalReceipts: number }> = []
      const client = {
        getBlockNumber: vi.fn(() => Promise.resolve(25n)),
        getBlock: vi.fn(({ blockNumber }: { blockNumber: bigint }) => Promise.resolve({
          timestamp,
          hash: blockNumber === 25n ? latestHash : blockHash,
        })),
        getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
          Promise.resolve(blockNumber >= 10n ? '0x6000' : '0x')),
        getLogs: vi.fn(() => Promise.resolve([])),
      } as unknown as PublicClient

      await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: emptyContract,
        payer,
        onProgress: (item) => progress.push({
          phase: item.phase,
          totalReceipts: item.totalReceipts,
        }),
      })

      expect(progress.some((item) => item.phase === 'revalidating')).toBe(false)
      expect(progress.some((item) => item.phase === 'scanning')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('discards a reorganized checkpoint and completes a full rescan before replacing it', async () => {
    const storage = createMemoryStorage()
    const reorgContract = '0x8888888888888888888888888888888888888888' as Address
    vi.stubGlobal('localStorage', storage)
    try {
      const event = fixtureEvent(reorgContract)
      const verified = verifyDistributionReceipt(
        event,
        fixtureReceipt(event),
        { timestamp, hash: blockHash },
        payer,
        { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: reorgContract },
      )
      const key = `arcsplit:onchain-analytics:v3:5042:${reorgContract}:${payer}`
      storage.setItem(key, JSON.stringify({
        version: 3,
        complete: true,
        recordsPreviouslyReceiptVerified: true,
        chainId: 5042,
        contractAddress: reorgContract,
        payer,
        deploymentBlock: '10',
        scannedThroughBlock: '20',
        scannedThroughHash: blockHash,
        records: [{ ...verified, blockNumber: verified.blockNumber.toString() }],
      }))
      const canonicalHash = `0x${'e'.repeat(64)}` as Hash
      const client = {
        getBlockNumber: vi.fn(async () => 25n),
        getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
          timestamp,
          hash: blockNumber === 20n ? `0x${'d'.repeat(64)}` as Hash : canonicalHash,
        })),
        getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber >= 10n ? '0x6000' as Hex : '0x' as Hex),
        getLogs: vi.fn(async (parameters: { fromBlock: bigint; toBlock: bigint }) => {
          expect(parameters).toMatchObject({ fromBlock: 10n, toBlock: 25n })
          return []
        }),
      } as unknown as PublicClient

      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: reorgContract,
        payer,
      })

      expect(result.records).toEqual([])
      expect(result.cacheWarning).toMatch(/full rescan was performed/i)
      expect(client.getLogs).toHaveBeenCalledOnce()
      expect(readOnchainScanCache({
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: reorgContract,
        payer,
      }, storage).snapshot?.records).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects a tampered cached record and rebuilds it from the original chain events', async () => {
    const storage = createMemoryStorage()
    const tamperedContract = '0x9999999999999999999999999999999999999999' as Address
    vi.stubGlobal('localStorage', storage)
    try {
      const event = fixtureEvent(tamperedContract)
      const verified = verifyDistributionReceipt(
        event,
        fixtureReceipt(event),
        { timestamp, hash: blockHash },
        payer,
        { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: tamperedContract },
      )
      const key = `arcsplit:onchain-analytics:v3:5042:${tamperedContract}:${payer}`
      storage.setItem(key, JSON.stringify({
        version: 3,
        complete: true,
        recordsPreviouslyReceiptVerified: true,
        chainId: 5042,
        contractAddress: tamperedContract,
        payer,
        deploymentBlock: '10',
        scannedThroughBlock: '20',
        scannedThroughHash: blockHash,
        records: [{
          ...verified,
          blockNumber: verified.blockNumber.toString(),
          totalRaw: '2000000',
          recipients: [
            { address: alice, amountRaw: '1500000' },
            { address: bob, amountRaw: '500000' },
          ],
        }],
      }))
      const latestHash = `0x${'d'.repeat(64)}` as Hash
      const client = {
        getBlockNumber: vi.fn(async () => 25n),
        getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
          timestamp,
          hash: [10n, 13n, 20n].includes(blockNumber) ? blockHash : latestHash,
        })),
        getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
          blockNumber >= 10n ? '0x6000' as Hex : '0x'),
        getTransactionReceipt: vi.fn(async () => fixtureReceipt(event)),
        getLogs: vi.fn(async (parameters: { fromBlock: bigint; toBlock: bigint }) => {
          expect(parameters).toMatchObject({ fromBlock: 10n, toBlock: 25n })
          return [event]
        }),
      } as unknown as PublicClient

      const result = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: tamperedContract,
        payer,
      })

      expect(result.records).toHaveLength(1)
      expect(result.records[0]?.totalRaw).toBe('1500000')
      expect(result.records[0]?.recipients).toEqual([
        { address: alice, amountRaw: '1000000' },
        { address: bob, amountRaw: '500000' },
      ])
      expect(result.cacheWarning).toMatch(/saved distribution record did not match/i)
      expect(client.getLogs).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('verifies saved history against matching ArcSplit events and rejects changed or missing events', async () => {
    const network = getArcNetwork(5042)!
    const event = fixtureEvent(network.contractAddress, txHash)
    const receipt = fixtureReceipt(event)
    const client = {
      chain: { id: 5042 },
      getTransaction: vi.fn(async () => ({
        hash: txHash,
        from: payer,
        to: network.contractAddress,
      })),
      getTransactionReceipt: vi.fn(async () => receipt),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
    } as unknown as PublicClient
    const savedEntry: SplitHistoryEntry = {
      id: 'history-entry',
      txHash,
      chainId: 5042,
      status: 'success',
      contractAddress: network.contractAddress,
      mode: 'fixed',
      totalRaw: '1500000',
      recipients: [
        { address: alice, amountRaw: '1000000' },
        { address: bob, amountRaw: '500000' },
      ],
      createdAt: Date.now(),
    }

    await expect(verifyHistoryDistributionReceipt(
      client,
      savedEntry,
      payer,
      'Arc Mainnet',
    )).resolves.toMatchObject({
      payer: expect.stringMatching(/^0xa{40}$/i),
      totalRaw: '1500000',
      recipients: savedEntry.recipients,
    })

    await expect(verifyHistoryDistributionReceipt(
      client,
      { ...savedEntry, totalRaw: '2000000' },
      payer,
      'Arc Mainnet',
    )).rejects.toThrow(/do not match the saved total/i)

    const receiptWithoutDistribution = { ...receipt, logs: receipt.logs.slice(0, 2) }
    vi.mocked(client.getTransactionReceipt).mockResolvedValue(
      receiptWithoutDistribution as Awaited<ReturnType<PublicClient['getTransactionReceipt']>>,
    )
    await expect(verifyHistoryDistributionReceipt(
      client,
      savedEntry,
      payer,
      'Arc Mainnet',
    )).rejects.toThrow(/no matching ArcSplit distribution event/i)
  })

  it('rejects receipt verification for the retired Mainnet contract before RPC access', async () => {
    const client = {
      chain: { id: 5042 },
      getTransaction: vi.fn(),
      getTransactionReceipt: vi.fn(),
    } as unknown as PublicClient
    const savedEntry: SplitHistoryEntry = {
      id: 'legacy-history-entry',
      txHash,
      chainId: 5042,
      status: 'success',
      contractAddress: ARCSPLIT_MAINNET_LEGACY_ADDRESS,
      mode: 'fixed',
      totalRaw: '1500000',
      recipients: [
        { address: alice, amountRaw: '1000000' },
        { address: bob, amountRaw: '500000' },
      ],
      createdAt: Date.now(),
    }

    await expect(verifyHistoryDistributionReceipt(
      client,
      savedEntry,
      payer,
      'Arc Mainnet',
    )).rejects.toThrow(/not a configured ArcSplit deployment/i)
    expect(client.getTransaction).not.toHaveBeenCalled()
    expect(client.getTransactionReceipt).not.toHaveBeenCalled()
  })

  it('retries transient RPC failures and times out stalled requests without returning partial results', async () => {
    const address = '0x5555555555555555555555555555555555555555' as Address
    const getLogs = vi.fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce([])
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: address,
      payer,
    })
    expect(result.coverage.scannedThroughBlock).toBe(10n)
    expect(getLogs).toHaveBeenCalledTimes(2)

    vi.useFakeTimers()
    try {
      const stalledClient = {
        getBlockNumber: vi.fn(() => new Promise<bigint>(() => {})),
      } as unknown as PublicClient
      const stalledScan = scanOnchainDistributions(stalledClient, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: address,
        payer: alice,
      })
      const timedOutScan = expect(stalledScan).rejects.toThrow(/failed\./i)

      await vi.runAllTimersAsync()
      await timedOutScan
      expect(stalledClient.getBlockNumber).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('respects Retry-After for rate-limited RPC requests', async () => {
    const address = '0x5757575757575757575757575757575757575757' as Address
    const rateLimitError = new HttpRequestError({
      details: 'Rate limit exceeded.',
      status: 429,
      headers: new Headers({ 'Retry-After': '2' }),
      url: 'https://rpc.arc.invalid',
    })
    const requestStartedAt: number[] = []
    const getLogs = vi.fn(() => {
      requestStartedAt.push(Date.now())
      return requestStartedAt.length === 1
        ? Promise.reject(rateLimitError)
        : Promise.resolve([])
    })
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: address,
      payer,
    })

    expect(result.coverage.scannedThroughBlock).toBe(10n)
    expect(getLogs).toHaveBeenCalledTimes(2)
    expect(requestStartedAt[1]! - requestStartedAt[0]!).toBeGreaterThanOrEqual(2_000)
  })

  it('classifies an HTTP-200 JSON-RPC -32005 rate-limit response and retries without splitting the range', async () => {
    const address = '0x5959595959595959595959595959595959595959' as Address
    const requests: Array<{ fromBlock: bigint; toBlock: bigint }> = []
    const responseBody = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32005, message: 'rate limit exceeded' },
    }
    const rateLimitError = Object.assign(new RpcRequestError({
      body: responseBody,
      error: responseBody.error,
      url: 'https://rpc.arc.invalid',
    }), { status: 200 })
    const getLogs = vi.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      requests.push({ fromBlock, toBlock })
      return requests.length === 1
        ? Promise.reject(rateLimitError)
        : Promise.resolve([])
    })
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: address,
      payer,
    })

    expect(result.coverage.scannedThroughBlock).toBe(10n)
    expect(requests).toEqual([
      { fromBlock: 0n, toBlock: 10n },
      { fromBlock: 0n, toBlock: 10n },
    ])
  })

  it('shares the eth_getLogs Retry-After cooldown between separate scan jobs', async () => {
    const addresses = [
      '0x6161616161616161616161616161616161616161',
      '0x6262626262626262626262626262626262626262',
    ] as Address[]
    const responseBody = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32005, message: 'rate limit exceeded' },
    }
    const rateLimitError = Object.assign(new RpcRequestError({
      body: responseBody,
      error: responseBody.error,
      url: 'https://rpc.arc.invalid',
    }), {
      status: 200,
      headers: new Headers({ 'Retry-After': '1' }),
    })
    const requestStartedAt: number[] = []
    const getLogs = vi.fn(() => {
      requestStartedAt.push(Date.now())
      return requestStartedAt.length <= 4
        ? Promise.reject(rateLimitError)
        : Promise.resolve([])
    })
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)

    try {
      const firstScan = scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: addresses[0]!,
        payer,
      })
      const secondScan = scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: addresses[1]!,
        payer,
      })

      await expect(firstScan).rejects.toThrow(/temporarily rate limited/i)
      const recovered = await secondScan

      expect(recovered.coverage.scannedThroughBlock).toBe(10n)
      expect(getLogs).toHaveBeenCalledTimes(5)
      for (let index = 1; index < requestStartedAt.length; index += 1) {
        expect(requestStartedAt[index]! - requestStartedAt[index - 1]!).toBeGreaterThanOrEqual(1_000)
      }
    } finally {
      random.mockRestore()
    }
  }, 20_000)

  it('splits a combined range-limit and rate-limit error down to single blocks while preserving verified records', async () => {
    const storage = createMemoryStorage()
    const combinedErrorContract = '0x8e8e8e8e8e8e8e8e8e8e8e8e8e8e8e8e8e8e8e8e' as Address
    const event = fixtureEvent(combinedErrorContract)
    const verifiedRecord = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: combinedErrorContract },
    )
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: combinedErrorContract,
      payer,
    }
    vi.stubGlobal('localStorage', storage)
    persistAnalyticsCache(storage, combinedErrorContract, [verifiedRecord])
    const cacheKey = `arcsplit:onchain-analytics:v3:5042:${combinedErrorContract}:${payer}`
    const parsedCache: unknown = JSON.parse(storage.getItem(cacheKey) ?? '{}')
    if (typeof parsedCache !== 'object' || parsedCache === null) {
      throw new Error('Expected the stored analytics cache to be an object.')
    }
    const cached = parsedCache as Record<string, unknown>
    cached.scannedThroughBlock = '999'
    cached.adaptiveBlockRange = '2'
    storage.setItem(cacheKey, JSON.stringify(cached))

    const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = []
    const combinedError = Object.assign(
      new Error('Request exceeds defined limit'),
      { details: 'rate limit exceeded' },
    )
    const client = {
      getBlockNumber: vi.fn(() => Promise.resolve(1_001n)),
      getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
        Promise.resolve(blockNumber >= 10n ? '0x6000' : '0x')),
      getTransactionReceipt: vi.fn(() => Promise.resolve(fixtureReceipt(event))),
      getLogs: vi.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        ranges.push({ fromBlock, toBlock })
        return toBlock > fromBlock
          ? Promise.reject(combinedError)
          : Promise.resolve([])
      }),
    } as unknown as PublicClient

    try {
      const result = await scanOnchainDistributions(client, options)

      expect(ranges).toEqual([
        { fromBlock: 1_000n, toBlock: 1_001n },
        { fromBlock: 1_000n, toBlock: 1_000n },
        { fromBlock: 1_001n, toBlock: 1_001n },
      ])
      expect(result.coverage.scannedThroughBlock).toBe(1_001n)
      expect(result.adaptiveBlockRange).toBe(1n)
      expect(result.records).toEqual([
        expect.objectContaining({ txHash, verificationStatus: 'receipt-verified' }),
      ])
      expect(readOnchainScanCache(options, storage).snapshot).toMatchObject({
        coverage: { scannedThroughBlock: 1_001n },
        records: [expect.objectContaining({ txHash })],
      })
      expect(readLiveOnchainScanCache(options).snapshot?.records).toEqual([
        expect.objectContaining({ txHash, verificationStatus: 'receipt-verified' }),
      ])
      const savedCache: unknown = JSON.parse(storage.getItem(cacheKey) ?? '{}')
      expect(savedCache).toMatchObject({ version: 3 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retries a single-block query when its combined range and rate-limit error is transient', async () => {
    const address = '0x8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d' as Address
    const requestStartedAt: number[] = []
    const combinedError = Object.assign(
      new Error('Request exceeds defined limit'),
      { details: 'rate limit exceeded' },
    )
    const getLogs = vi.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      requestStartedAt.push(Date.now())
      expect({ fromBlock, toBlock }).toEqual({ fromBlock: 10n, toBlock: 10n })
      return requestStartedAt.length === 1
        ? Promise.reject(combinedError)
        : Promise.resolve([])
    })
    const client = {
      getBlockNumber: vi.fn(() => Promise.resolve(10n)),
      getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
        Promise.resolve(blockNumber >= 10n ? '0x6000' as Hex : '0x')),
      getLogs,
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: address,
      payer,
    })

    expect(result.coverage.scannedThroughBlock).toBe(10n)
    expect(getLogs).toHaveBeenCalledTimes(2)
    expect(requestStartedAt[1]! - requestStartedAt[0]!).toBeGreaterThanOrEqual(2_000)
  })

  it('keeps a 100-block range intact through rate limiting and resumes from its verified checkpoint', async () => {
    const storage = createMemoryStorage()
    const rateLimitedContract = '0x8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f' as Address
    const event = fixtureEvent(rateLimitedContract)
    const verifiedRecord = verifyDistributionReceipt(
      event,
      fixtureReceipt(event),
      { timestamp, hash: blockHash },
      payer,
      { chainId: 5042, networkName: 'Arc Mainnet', contractAddress: rateLimitedContract },
    )
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: rateLimitedContract,
      payer,
    }
    vi.stubGlobal('localStorage', storage)
    persistAnalyticsCache(storage, rateLimitedContract, [verifiedRecord])
    const cacheKey = `arcsplit:onchain-analytics:v3:5042:${rateLimitedContract}:${payer}`
    const cached = JSON.parse(storage.getItem(cacheKey) ?? '{}')
    cached.scannedThroughBlock = '34538554'
    cached.adaptiveBlockRange = '100'
    storage.setItem(cacheKey, JSON.stringify(cached))

    let latestBlock = 34_538_554n
    let rateLimited = true
    const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = []
    const rateLimitError = new Error('rate limit exceeded')
    const getLogs = vi.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      ranges.push({ fromBlock, toBlock })
      return rateLimited ? Promise.reject(rateLimitError) : Promise.resolve([])
    })
    const client = {
      getBlockNumber: vi.fn(async () => latestBlock),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 10n ? '0x6000' as Hex : '0x'),
      getTransactionReceipt: vi.fn(async () => fixtureReceipt(event)),
      getLogs,
    } as unknown as PublicClient

    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const initial = await scanOnchainDistributions(client, options)
      expect(initial.records[0]?.verificationStatus).toBe('receipt-verified')

      latestBlock = 34_538_654n
      await expect(scanOnchainDistributions(client, options))
        .rejects.toThrow(/temporarily rate limited/i)

      expect(ranges).toEqual(Array.from({ length: 4 }, () => ({
        fromBlock: 34_538_555n,
        toBlock: 34_538_654n,
      })))
      expect(readOnchainScanCache(options, storage).snapshot?.coverage.scannedThroughBlock)
        .toBe(34_538_554n)
      expect(readLiveOnchainScanCache(options).snapshot?.records).toEqual([
        expect.objectContaining({ txHash, verificationStatus: 'receipt-verified' }),
      ])

      await expect(scanOnchainDistributions(client, options))
        .rejects.toThrow(/temporarily rate limited/i)
      expect(getLogs).toHaveBeenCalledTimes(4)

      await new Promise((resolve) => setTimeout(resolve, 5_000))
      rateLimited = false
      const recovered = await scanOnchainDistributions(client, options)

      expect(ranges[4]).toEqual({ fromBlock: 34_538_555n, toBlock: 34_538_654n })
      expect(recovered.coverage.scannedThroughBlock).toBe(34_538_654n)
      expect(recovered.adaptiveBlockRange).toBe(100n)
      expect(recovered.records).toEqual([
        expect.objectContaining({ txHash, verificationStatus: 'receipt-verified' }),
      ])
    } finally {
      random.mockRestore()
      vi.unstubAllGlobals()
    }
  }, 20_000)

  it('applies jittered exponential backoff to Analytics logs within the retry limit', async () => {
    const address = '0x5656565656565656565656565656565656565656' as Address
    const rateLimitError = new HttpRequestError({
      details: 'Rate limit exceeded.',
      status: 429,
      url: 'https://rpc.arc.invalid',
    })
    const requestStartedAt: number[] = []
    const getLogs = vi.fn(() => {
      requestStartedAt.push(Date.now())
      return Promise.reject(rateLimitError)
    })
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient

    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      await expect(scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: address,
        payer,
      })).rejects.toThrow(/temporarily rate limited/i)

      expect(getLogs).toHaveBeenCalledTimes(4)
      expect(requestStartedAt[1]! - requestStartedAt[0]!).toBeGreaterThanOrEqual(500)
      expect(requestStartedAt[2]! - requestStartedAt[1]!).toBeGreaterThanOrEqual(1_000)
      expect(requestStartedAt[3]! - requestStartedAt[2]!).toBeGreaterThanOrEqual(2_000)
    } finally {
      random.mockRestore()
    }
  }, 20_000)

  it('retries textual rate-limit errors without an HTTP status', async () => {
    const address = '0x5858585858585858585858585858585858585858' as Address
    const getBlockNumber = vi.fn()
      .mockRejectedValueOnce(new Error('rate limit exceeded'))
      .mockResolvedValueOnce(10n)
    const client = {
      getBlockNumber,
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs: vi.fn(async () => []),
    } as unknown as PublicClient

    const result = await scanOnchainDistributions(client, {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: address,
      payer,
    })

    expect(result.coverage.scannedThroughBlock).toBe(10n)
    expect(getBlockNumber).toHaveBeenCalledTimes(2)
  }, 15_000)

  it('honors Retry-After while a second scan job is queued', async () => {
    const firstContract = '0x9191919191919191919191919191919191919191' as Address
    const secondContract = '0x9292929292929292929292929292929292929292' as Address
    const requestStartedAt: number[] = []
    const rateLimitError = new HttpRequestError({
      details: 'Rate limit exceeded.',
      status: 429,
      headers: new Headers({ 'Retry-After': '1' }),
      url: 'https://rpc.arc.invalid',
    })
    const getBlockNumber = vi.fn(() => {
      requestStartedAt.push(Date.now())
      return requestStartedAt.length === 1
        ? Promise.reject(rateLimitError)
        : Promise.resolve(10n)
    })
    const client = {
      getBlockNumber,
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs: vi.fn(async () => []),
    } as unknown as PublicClient
    const scans = [firstContract, secondContract].map((contractAddress) =>
      scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress,
        payer,
      })
    )

    await Promise.all(scans)

    expect(getBlockNumber).toHaveBeenCalledTimes(3)
    expect(requestStartedAt[1]! - requestStartedAt[0]!).toBeGreaterThanOrEqual(1_000)
  }, 20_000)

  it('serializes and paces concurrent contract log requests', async () => {
    const storage = createMemoryStorage()
    vi.stubGlobal('localStorage', storage)
    const contractAddresses = Array.from({ length: 3 }, (_, index) =>
      `0x${(index + 1).toString(16).padStart(40, '0')}` as Address,
    )
    let activeLogRequests = 0
    let maxActiveLogRequests = 0
    const logRequestStarts: number[] = []
    const releaseLogRequests: Array<() => void> = []
    const getLogs = vi.fn(() => new Promise<never[]>((resolve) => {
      activeLogRequests += 1
      maxActiveLogRequests = Math.max(maxActiveLogRequests, activeLogRequests)
      logRequestStarts.push(Date.now())
      releaseLogRequests.push(() => {
        activeLogRequests -= 1
        resolve([])
      })
    }))
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient

    try {
      const scans = contractAddresses.map((contractAddress) =>
        scanOnchainDistributions(client, {
          chainId: 5042,
          networkName: 'Arc Mainnet',
          contractAddress,
          payer,
        }),
      )

      for (let index = 0; index < contractAddresses.length; index += 1) {
        await vi.waitFor(
          () => expect(releaseLogRequests).toHaveLength(1),
          { timeout: 10_000 },
        )
        const release = releaseLogRequests.shift()
        if (!release) throw new Error('Expected one throttled log request to be pending.')
        release()
      }
      await Promise.all(scans)

      expect(getLogs).toHaveBeenCalledTimes(3)
      expect(maxActiveLogRequests).toBe(1)
      for (let index = 1; index < logRequestStarts.length; index += 1) {
        expect(logRequestStarts[index]! - logRequestStarts[index - 1]!).toBeGreaterThanOrEqual(1_990)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  }, 20_000)

  it('logs redacted RPC method, contract, range, duration, and failure diagnostics', async () => {
    const diagnosticContract = '0x7777777777777777777777777777777777777777' as Address
    const privatePayload = `0x${'a'.repeat(64)}`
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('DEV', true)
    try {
      const client = {
        getBlockNumber: vi.fn(() => Promise.resolve(10n)),
        getBlock: vi.fn(() => Promise.resolve({ timestamp, hash: blockHash })),
        getBytecode: vi.fn(({ blockNumber }: { blockNumber: bigint }) =>
          Promise.resolve(blockNumber >= 5n ? '0x6000' : '0x')),
        getLogs: vi.fn(() => Promise.reject(new Error(`RPC failed for ${privatePayload}`))),
      } as unknown as PublicClient

      const failure = await scanOnchainDistributions(client, {
        chainId: 5042,
        networkName: 'Arc Mainnet',
        contractAddress: diagnosticContract,
        payer,
      }).then(() => undefined, (error: unknown) => error)

      expect(failure).toBeInstanceOf(Error)
      expect(failure instanceof Error ? failure.message : '').toMatch(/could not scan ArcSplit event logs/i)
      expect(failure instanceof Error ? failure.message : '').not.toContain(privatePayload)

      expect(warn).toHaveBeenCalledWith('[ArcSplit analytics RPC]', expect.objectContaining({
        method: 'eth_getLogs',
        contractAddress: diagnosticContract,
        fromBlock: '5',
        toBlock: '10',
        attempt: 1,
        durationMs: expect.any(Number),
        error: expect.stringContaining('[REDACTED]'),
      }))
      expect(JSON.stringify(warn.mock.calls)).not.toContain(privatePayload)
    } finally {
      debug.mockRestore()
      warn.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('fails the whole scan rather than returning an incomplete result after an RPC error', async () => {
    const address = '0x5555555555555555555555555555555555555555' as Address
    const storage = createMemoryStorage()
    vi.stubGlobal('localStorage', storage)
    const cacheKey = `arcsplit:onchain-analytics:v3:5042002:${address}:${payer}`
    const getLogs = vi.fn()
      .mockRejectedValueOnce(new Error('historical log service unavailable'))
      .mockRejectedValueOnce(new Error('historical log service unavailable'))
      .mockRejectedValueOnce(new Error('historical log service unavailable'))
      .mockRejectedValueOnce(new Error('historical log service unavailable'))
      .mockResolvedValueOnce([])
    const client = {
      getBlockNumber: vi.fn(async () => 10n),
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getBytecode: vi.fn(async () => '0x6000' as Hex),
      getLogs,
    } as unknown as PublicClient

    try {
      const options = {
        chainId: 5042002,
        networkName: 'Arc Testnet',
        contractAddress: address,
        payer,
      }
      await expect(scanOnchainDistributions(client, options))
        .rejects.toThrow(/could not scan ArcSplit event logs/i)
      expect(storage.getItem(cacheKey)).toBeNull()
      expect(getLogs).toHaveBeenCalledTimes(4)

      const recovered = await scanOnchainDistributions(client, options)
      expect(recovered.coverage.scannedThroughBlock).toBe(10n)
      const persistedCache = storage.getItem(cacheKey)
      expect(persistedCache).not.toBeNull()
      if (persistedCache === null) throw new Error('Expected the verified scan checkpoint to be persisted.')
      expect(JSON.parse(persistedCache)).not.toHaveProperty('recordsPreviouslyReceiptVerified')
      expect(getLogs).toHaveBeenCalledTimes(5)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps verified Mainnet analytics and its checkpoint when Zerion rate-limits refresh', async () => {
    const storage = createMemoryStorage()
    const mainnetPayer = '0xdadadadadadadadadadadadadadadadadadadada' as Address
    const hash = `0x${'f'.repeat(64)}` as Hash
    const event = encodedDistributedLog(ARCSPLIT_MAINNET_ANALYTICS_ADDRESS, hash, 13n, {
      payer: mainnetPayer,
      totalAmount: 1_500_000n,
      recipientCount: 2n,
    }, 3)
    const fetchApi = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        transactionHashes: [hash],
        checkpoint: hash,
        nextCursor: null,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{}', {
        status: 429,
        headers: { 'RateLimit-Org-Second-Reset': '1' },
      }))
    const client = {
      getBlock: vi.fn(async () => ({ timestamp, hash: blockHash })),
      getTransactionReceipt: vi.fn(async () => fixtureReceipt(event, { from: mainnetPayer })),
    } as unknown as PublicClient
    const options = {
      chainId: 5042,
      networkName: 'Arc Mainnet',
      contractAddress: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      payer: mainnetPayer,
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetchApi)
    try {
      const initial = await scanOnchainDistributions(client, options)
      const refresh = await scanOnchainDistributions(client, options)

      expect(initial.records).toEqual([
        expect.objectContaining({ txHash: hash, verificationStatus: 'receipt-verified' }),
      ])
      expect(refresh.records).toEqual(initial.records)
      expect(refresh.discoveryCheckpoint).toBe(hash)
      expect(refresh.discoveryComplete).toBe(true)
      expect(refresh.syncWarning).toMatch(/temporarily rate limited/i)
      expect(readOnchainScanCache(options, storage).snapshot?.discoveryCheckpoint).toBe(hash)
      expect(fetchApi).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
