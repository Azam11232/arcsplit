import {
  createPublicClient,
  decodeEventLog,
  getAddress,
  http,
  isAddress,
  parseAbiItem,
  TransactionReceiptNotFoundError,
  toEventSelector,
} from 'viem'
import type { Address, Hash, Hex, PublicClient } from 'viem'
import { ARC_MAINNET_CHAIN_ID, getArcNetwork } from './arcsplit'
import { ARCSPLIT_MAINNET_ANALYTICS_ADDRESS } from './arcsplitMainnetAddress'
import type { SplitHistoryEntry } from './splitStorage'
import { redactTelemetryText } from './telemetrySecurity'
import {
  createZerionRequestScheduler,
  ZerionRateLimitError,
} from './zerionRequestScheduler'

const distributedEvent = parseAbiItem(
  'event Distributed(address indexed payer, uint256 totalAmount, uint256 recipientCount)',
)
const recipientPayoutEvent = parseAbiItem(
  'event RecipientPayout(address indexed recipient, uint256 amount)',
)
const distributedTopic = toEventSelector(distributedEvent)
const recipientPayoutTopic = toEventSelector(recipientPayoutEvent)

const INITIAL_LOG_BLOCK_RANGE = 500n
const MAX_LOG_BLOCK_RANGE = 1_000n
const RECEIPT_CONCURRENCY = 4
const RPC_MAX_CONCURRENT_REQUESTS = 1
const RPC_MIN_REQUEST_INTERVAL_MS = 2_000
const RPC_QUEUED_REQUEST_INTERVAL_MS = 750
const RPC_TIMEOUT_MS = 12_000
const RPC_RETRY_BASE_DELAY_MS = 250
const RPC_RETRY_MAX_DELAY_MS = 8_000
const RPC_RATE_LIMIT_RETRY_BASE_DELAY_MS = 1_000
const RPC_RATE_LIMIT_RETRY_MAX_DELAY_MS = 30_000
const RPC_MAX_ATTEMPTS = 4
const RPC_RATE_LIMIT_SCAN_COOLDOWN_MS = 5_000
const RECEIPT_RETRY_BASE_COOLDOWN_MS = 60_000
const RECEIPT_RETRY_MAX_COOLDOWN_MS = 30 * 60_000
const RECEIPT_RETRY_MAX_ATTEMPTS = 6
const CACHE_VERSION = 3
const CACHE_PREFIX = 'arcsplit:onchain-analytics'

type EventLog = {
  address: Address
  blockNumber: bigint | null
  blockHash: Hash | null
  logIndex: number | null
  removed?: boolean
  transactionHash: Hash | null
  data: Hex
  topics: [Hex, ...Hex[]]
}

interface PendingReceiptEvent {
  address: Address
  blockNumber: bigint
  blockHash: Hash
  logIndex: number
  transactionHash: Hash
  data: Hex
  topics: [Hex, ...Hex[]]
}

type ReceiptLog = {
  address: Address
  data: Hex
  logIndex: number
  topics: readonly Hex[]
}

type ReceiptForVerification = {
  blockNumber: bigint
  blockHash: Hash
  from?: Address
  logs: readonly ReceiptLog[]
  status: 'success' | 'reverted'
  to: Address | null
  transactionHash: Hash
}

export interface OnchainDistributionRecord {
  id: string
  chainId: number
  contractAddress: Address
  networkName: string
  payer: Address
  txHash: Hash
  blockNumber: bigint
  blockHash: Hash
  logIndex: number
  createdAt: number
  totalRaw: string
  recipients: Array<{ address: Address; amountRaw: string }>
  status: 'success'
  verificationStatus: 'receipt-verified' | 'unverified'
  verificationEvidence?: OnchainVerificationEvidence
}

interface OnchainVerificationEvidence {
  receiptStatus: 'success' | 'reverted'
  transactionHash: Hash
  blockNumber: string
  blockHash: Hash
  from?: Address
  to: Address | null
  blockTimestamp: string
  logs: ReceiptLog[]
}

export interface OnchainScanProgress {
  phase: 'discovering' | 'revalidating' | 'scanning' | 'verifying' | 'confirming'
  fromBlock?: bigint
  toBlock?: bigint
  blocksScanned: bigint
  totalBlocks: bigint
  receiptsChecked: number
  totalReceipts: number
}

export interface OnchainScanResult {
  records: OnchainDistributionRecord[]
  discoveryCheckpoint?: Hash
  discoveryComplete?: boolean
  verifiedTransactionHashes?: Hash[]
  lastSyncedAt?: number
  syncWarning?: string
  unverifiedReceipts?: Array<{
    txHash: Hash
    blockNumber: bigint
    message: string
  }>
  pendingReceipts?: PendingReceiptEvent[]
  adaptiveBlockRange?: bigint
  coverage: {
    deploymentBlock: bigint
    deploymentTimestamp?: number
    scannedThroughBlock: bigint
    scannedThroughHash?: Hash
    contracts?: Array<{
      contractAddress: Address
      deploymentBlock: bigint
      deploymentTimestamp?: number
      scannedThroughBlock: bigint
    }>
    expectedContractCount?: number
  }
  cacheWarning?: string
}

export interface OnchainScanOptions {
  chainId: number
  networkName: string
  contractAddress: Address
  payer: Address
  forceRescan?: boolean
  onProgress?: (progress: OnchainScanProgress) => void
}

interface WalletScanCache {
  deploymentBlock: bigint
  deploymentTimestamp?: number
  scannedThroughBlock: bigint
  scannedThroughHash?: Hash
  discoveryCheckpoint?: Hash
  discoveryComplete?: boolean
  verifiedTransactionHashes?: Hash[]
  lastSyncedAt?: number
  adaptiveBlockRange: bigint
  records: OnchainDistributionRecord[]
  pendingRecords: OnchainDistributionRecord[]
  pendingReceipts: PendingReceiptEvent[]
  receiptRetryStates: Map<string, ReceiptRetryState>
}

interface ReceiptRetryState {
  attempts: number
  retryAfter: number
}

export interface OnchainCacheReadResult {
  snapshot?: OnchainScanResult
  warning?: string
  verified?: boolean
  receiptRetryStates?: Map<string, ReceiptRetryState>
}

class CachedRecordVerificationError extends Error {}
class ReceiptLookupUnavailableError extends Error {}
class RpcRateLimitError extends Error {
  constructor(message: string, readonly retryAt: number) {
    super(message)
    this.name = 'RpcRateLimitError'
  }
}

const liveVerifiedDistributionRecords = new WeakSet<object>()
const fallbackReceiptClients = new WeakMap<object, PublicClient[]>()

export function isLiveVerifiedDistributionRecord(record: OnchainDistributionRecord): boolean {
  return liveVerifiedDistributionRecords.has(record)
}

function markLiveVerifiedDistributionRecord(record: OnchainDistributionRecord): OnchainDistributionRecord {
  liveVerifiedDistributionRecords.add(record)
  return record
}

const deploymentBlocks = new Map<string, bigint>()
const scanCaches = new Map<string, WalletScanCache>()
let activeRpcRequests = 0
const queuedRpcRequests: Array<() => void> = []
let nextRpcRequestAt = 0
let rpcCooldownUntil = 0
interface LogRpcThrottle {
  retryAt: number
  nextRequestAt: number
  consecutiveRateLimits: number
}
const logRpcThrottles = new Map<string, LogRpcThrottle>()
const analyticsLogClients = new WeakMap<object, PublicClient>()
const analyticsScanTails = new Map<string, Promise<void>>()
const fallbackRpcEndpointKeys = new WeakMap<object, string>()
let nextFallbackRpcEndpointId = 0
const rateLimitedScanCooldowns = new Map<string, { retryAt: number; message: string }>()
const scanJobs = new Map<string, {
  promise: Promise<OnchainScanResult>
  listeners: Set<(progress: OnchainScanProgress) => void>
  forceRescan: boolean
}>()

function normalizedAddress(address: string): string {
  return address.toLowerCase()
}

function rpcEndpointUrl(client: PublicClient): string | undefined {
  return client.transport?.url ?? client.transport?.value?.url
    ?? client.chain?.rpcUrls.default.http[0]
}

function rpcEndpointKey(client: PublicClient, chainId: number): string {
  const url = rpcEndpointUrl(client)
  if (url) return url

  let endpoint = fallbackRpcEndpointKeys.get(client)
  if (!endpoint) {
    endpoint = `chain:${client.chain?.id ?? chainId}:client:${nextFallbackRpcEndpointId}`
    nextFallbackRpcEndpointId += 1
    fallbackRpcEndpointKeys.set(client, endpoint)
  }
  return endpoint
}

function analyticsLogClient(client: PublicClient): PublicClient {
  const cached = analyticsLogClients.get(client)
  if (cached) return cached

  const url = rpcEndpointUrl(client)
  if (!url || !client.chain || client.transport?.type !== 'http') return client

  const logClient = createPublicClient({
    chain: client.chain,
    transport: http(url, { retryCount: 0, timeout: RPC_TIMEOUT_MS }),
  })
  analyticsLogClients.set(client, logClient)
  return logClient
}

function withAnalyticsScanLimit<T>(endpoint: string, scan: () => Promise<T>): Promise<T> {
  const previous = analyticsScanTails.get(endpoint) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(scan)
  const tail = current.then(() => undefined, () => undefined)
  analyticsScanTails.set(endpoint, tail)
  return current.finally(() => {
    if (analyticsScanTails.get(endpoint) === tail) analyticsScanTails.delete(endpoint)
  })
}

function isHash(value: unknown): value is Hash {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value)
}

function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value)
}

function cacheKey(options: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'payer'>): string {
  return `${CACHE_PREFIX}:v${CACHE_VERSION}:${options.chainId}:${normalizedAddress(options.contractAddress)}:${normalizedAddress(options.payer)}`
}

function parseVerificationEvidence(value: unknown): OnchainVerificationEvidence | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const evidence = value as Record<string, unknown>
  if (
    (evidence.receiptStatus !== 'success' && evidence.receiptStatus !== 'reverted')
    || !isHash(evidence.transactionHash)
    || !isDecimal(evidence.blockNumber)
    || !isHash(evidence.blockHash)
    || !isDecimal(evidence.blockTimestamp)
    || (evidence.from !== undefined && (typeof evidence.from !== 'string' || !isAddress(evidence.from)))
    || (evidence.to !== null && (typeof evidence.to !== 'string' || !isAddress(evidence.to)))
    || !Array.isArray(evidence.logs)
  ) return undefined

  const logs: ReceiptLog[] = []
  for (const value of evidence.logs) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const log = value as Record<string, unknown>
    if (
      typeof log.address !== 'string'
      || !isAddress(log.address)
      || typeof log.data !== 'string'
      || !/^0x(?:[0-9a-f]{2})*$/i.test(log.data)
      || typeof log.logIndex !== 'number'
      || !Number.isSafeInteger(log.logIndex)
      || log.logIndex < 0
      || !Array.isArray(log.topics)
      || !log.topics.every(isHash)
    ) return undefined
    logs.push({
      address: getAddress(log.address),
      data: log.data as Hex,
      logIndex: log.logIndex,
      topics: log.topics as Hex[],
    })
  }

  return {
    receiptStatus: evidence.receiptStatus,
    transactionHash: evidence.transactionHash,
    blockNumber: evidence.blockNumber,
    blockHash: evidence.blockHash,
    ...(evidence.from === undefined ? {} : { from: getAddress(evidence.from as string) }),
    to: evidence.to === null ? null : getAddress(evidence.to as string),
    blockTimestamp: evidence.blockTimestamp,
    logs,
  }
}

function browserStorage(): Storage | undefined {
  try {
    return typeof globalThis.localStorage === 'undefined' ? undefined : globalThis.localStorage
  } catch {
    return undefined
  }
}

function validateCachedRecord(
  value: unknown,
  context: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'networkName' | 'payer'>,
  deploymentBlock: bigint,
  scannedThroughBlock: bigint,
  verifyEvidence: boolean,
): OnchainDistributionRecord | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (
    record.chainId !== context.chainId
    || typeof record.contractAddress !== 'string'
    || normalizedAddress(record.contractAddress) !== normalizedAddress(context.contractAddress)
    || typeof record.payer !== 'string'
    || normalizedAddress(record.payer) !== normalizedAddress(context.payer)
    || typeof record.txHash !== 'string'
    || !isHash(record.txHash)
    || !isHash(record.blockHash)
    || !isDecimal(record.blockNumber)
    || !isDecimal(record.totalRaw)
    || typeof record.logIndex !== 'number'
    || !Number.isSafeInteger(record.logIndex)
    || record.logIndex < 0
    || typeof record.createdAt !== 'number'
    || !Number.isSafeInteger(record.createdAt)
    || record.createdAt <= 0
    || record.status !== 'success'
    || !Array.isArray(record.recipients)
  ) return undefined

  const blockNumber = BigInt(record.blockNumber)
  const totalRaw = BigInt(record.totalRaw)
  if (blockNumber < deploymentBlock || blockNumber > scannedThroughBlock || totalRaw <= 0n) return undefined
  if (record.recipients.length === 0 || record.recipients.length > 50) return undefined

  let payoutTotal = 0n
  const recipients: Array<{ address: Address; amountRaw: string }> = []
  const seenRecipients = new Set<string>()
  for (const recipientValue of record.recipients) {
    if (!recipientValue || typeof recipientValue !== 'object') return undefined
    const recipient = recipientValue as Record<string, unknown>
    if (
      typeof recipient.address !== 'string'
      || !isAddress(recipient.address)
      || !isDecimal(recipient.amountRaw)
      || BigInt(recipient.amountRaw) <= 0n
      || seenRecipients.has(normalizedAddress(recipient.address))
    ) return undefined
    seenRecipients.add(normalizedAddress(recipient.address))
    payoutTotal += BigInt(recipient.amountRaw)
    recipients.push({
      address: getAddress(recipient.address),
      amountRaw: recipient.amountRaw,
    })
  }
  if (payoutTotal !== totalRaw) return undefined

  const txHash = record.txHash as Hash
  const id = `${context.chainId}:${txHash.toLowerCase()}:${record.logIndex}`
  if (record.id !== id) return undefined

  const cachedRecord: OnchainDistributionRecord = {
    id,
    chainId: context.chainId,
    contractAddress: getAddress(context.contractAddress),
    networkName: context.networkName,
    payer: getAddress(context.payer),
    txHash,
    blockNumber,
    blockHash: record.blockHash,
    logIndex: record.logIndex,
    createdAt: record.createdAt,
    totalRaw: record.totalRaw,
    recipients,
    status: 'success',
    verificationStatus: 'unverified',
  }
  if (!verifyEvidence || !Object.prototype.hasOwnProperty.call(record, 'verificationEvidence')) {
    return cachedRecord
  }

  const evidence = parseVerificationEvidence(record.verificationEvidence)
  if (!evidence) return undefined
  const receipt: ReceiptForVerification = {
    transactionHash: evidence.transactionHash,
    blockNumber: BigInt(evidence.blockNumber),
    blockHash: evidence.blockHash,
    status: evidence.receiptStatus,
    ...(evidence.from === undefined ? {} : { from: evidence.from }),
    to: evidence.to,
    logs: evidence.logs,
  }
  const event = evidence.logs.find((log) =>
    log.logIndex === cachedRecord.logIndex
    && normalizedAddress(log.address) === normalizedAddress(context.contractAddress)
    && log.topics[0]?.toLowerCase() === distributedTopic.toLowerCase(),
  )
  if (!event) return undefined

  try {
    const verified = verifyDistributionReceipt(
      eventLogFromReceipt(event, receipt),
      receipt,
      { timestamp: BigInt(evidence.blockTimestamp), hash: evidence.blockHash },
      context.payer,
      context,
    )
    return verified.id === cachedRecord.id && cachedRecordMatches(cachedRecord, verified)
      ? verified
      : undefined
  } catch {
    return undefined
  }
}

function readReceiptRetryStates(value: unknown): Map<string, ReceiptRetryState> {
  const states = new Map<string, ReceiptRetryState>()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return states

  const now = Date.now()
  for (const [hash, entry] of Object.entries(value)) {
    if (!isHash(hash) || !entry || typeof entry !== 'object') continue
    const state = entry as Record<string, unknown>
    if (
      typeof state.attempts !== 'number'
      || !Number.isSafeInteger(state.attempts)
      || state.attempts < 1
      || typeof state.retryAfter !== 'number'
      || !Number.isSafeInteger(state.retryAfter)
      || state.retryAfter < 0
    ) continue

    states.set(hash.toLowerCase(), {
      attempts: Math.min(state.attempts, RECEIPT_RETRY_MAX_ATTEMPTS),
      retryAfter: Math.min(state.retryAfter, now + RECEIPT_RETRY_MAX_COOLDOWN_MS),
    })
  }
  return states
}

function receiptRetryState(
  states: Map<string, ReceiptRetryState>,
  hash: Hash,
): ReceiptRetryState | undefined {
  return states.get(hash.toLowerCase())
}

function receiptRetryIsDue(states: Map<string, ReceiptRetryState>, hash: Hash): boolean {
  const state = receiptRetryState(states, hash)
  return state === undefined || state.retryAfter <= Date.now()
}

function recordReceiptLookupFailure(states: Map<string, ReceiptRetryState>, hash: Hash): void {
  const previous = receiptRetryState(states, hash)
  if (previous && previous.retryAfter > Date.now()) return

  const attempts = Math.min(
    (previous?.attempts ?? 0) + 1,
    RECEIPT_RETRY_MAX_ATTEMPTS,
  )
  const baseDelay = Math.min(
    RECEIPT_RETRY_MAX_COOLDOWN_MS,
    RECEIPT_RETRY_BASE_COOLDOWN_MS * (2 ** (attempts - 1)),
  )
  const delay = Math.min(
    RECEIPT_RETRY_MAX_COOLDOWN_MS,
    Math.floor(baseDelay * (0.75 + Math.random() * 0.5)),
  )
  states.set(hash.toLowerCase(), { attempts, retryAfter: Date.now() + delay })
}

function receiptRetryMessage(retryAfter: number): string {
  return `Receipt lookup is cooling down after a temporary RPC failure; retry after ${new Date(retryAfter).toISOString()}.`
}

function pendingReceiptKey(event: PendingReceiptEvent): string {
  return `${event.transactionHash.toLowerCase()}:${event.logIndex}`
}

function toPendingReceiptEvent(log: EventLog): PendingReceiptEvent {
  if (
    log.blockNumber === null
    || log.blockHash === null
    || log.logIndex === null
    || !log.transactionHash
  ) {
    throw new Error('An ArcSplit event is missing its receipt reference.')
  }
  return {
    address: log.address,
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    logIndex: log.logIndex,
    transactionHash: log.transactionHash,
    data: log.data,
    topics: log.topics,
  }
}

function validatePendingReceipt(
  value: unknown,
  options: Pick<OnchainScanOptions, 'contractAddress' | 'payer'>,
  deploymentBlock: bigint,
  scannedThroughBlock: bigint,
): PendingReceiptEvent | undefined {
  if (!value || typeof value !== 'object') return undefined
  const event = value as Record<string, unknown>
  if (
    typeof event.address !== 'string'
    || !isAddress(event.address)
    || normalizedAddress(event.address) !== normalizedAddress(options.contractAddress)
    || !isDecimal(event.blockNumber)
    || !isHash(event.blockHash)
    || typeof event.logIndex !== 'number'
    || !Number.isSafeInteger(event.logIndex)
    || event.logIndex < 0
    || !isHash(event.transactionHash)
    || typeof event.data !== 'string'
    || !/^0x(?:[0-9a-f]{2})*$/i.test(event.data)
    || !Array.isArray(event.topics)
  ) return undefined

  const blockNumber = BigInt(event.blockNumber)
  if (blockNumber < deploymentBlock || blockNumber > scannedThroughBlock) return undefined
  const [signature, ...indexedTopics] = event.topics
  if (!isHash(signature) || !indexedTopics.every(isHash)) return undefined
  const topics: [Hex, ...Hex[]] = [signature, ...indexedTopics]
  try {
    const decoded = decodeEventLog({
      abi: [distributedEvent],
      data: event.data as Hex,
      topics,
    })
    if (normalizedAddress(decoded.args.payer) !== normalizedAddress(options.payer)) return undefined
  } catch {
    return undefined
  }

  return {
    address: getAddress(event.address),
    blockNumber,
    blockHash: event.blockHash,
    logIndex: event.logIndex,
    transactionHash: event.transactionHash,
    data: event.data as Hex,
    topics,
  }
}

export function readOnchainScanCache(
  options: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'networkName' | 'payer'>,
  storage: Storage | undefined = browserStorage(),
): OnchainCacheReadResult {
  if (!storage) return { warning: 'Browser storage is unavailable; this scan cannot be cached.' }

  const key = cacheKey(options)
  let serialized: string | null
  try {
    serialized = storage.getItem(key)
  } catch {
    return { warning: 'Browser storage could not be read; a fresh scan will be performed.' }
  }
  if (serialized === null) return {}

  try {
    const cached: unknown = JSON.parse(serialized)
    if (!cached || typeof cached !== 'object') throw new Error('Invalid cache envelope.')
    const envelope = cached as Record<string, unknown>
    if (
      envelope.version !== CACHE_VERSION
      || envelope.complete !== true
      || envelope.chainId !== options.chainId
      || typeof envelope.contractAddress !== 'string'
      || normalizedAddress(envelope.contractAddress) !== normalizedAddress(options.contractAddress)
      || typeof envelope.payer !== 'string'
      || normalizedAddress(envelope.payer) !== normalizedAddress(options.payer)
      || !isDecimal(envelope.deploymentBlock)
      || !isDecimal(envelope.scannedThroughBlock)
      || !Array.isArray(envelope.records)
    ) throw new Error('Invalid or incomplete cache checkpoint.')

    const isMainnetCache = options.chainId === ARC_MAINNET_CHAIN_ID
    const hasDiscoveryCheckpoint = Object.prototype.hasOwnProperty.call(
      envelope,
      'discoveryCheckpoint',
    )
    const discoveryCheckpointValid = !hasDiscoveryCheckpoint || isHash(envelope.discoveryCheckpoint)
    const discoveryComplete = isMainnetCache
      && envelope.discoveryComplete === true
      && discoveryCheckpointValid
    const discoveryCheckpoint = isHash(envelope.discoveryCheckpoint)
      ? envelope.discoveryCheckpoint
      : undefined
    const scannedThroughHash = isHash(envelope.scannedThroughHash)
      ? envelope.scannedThroughHash
      : undefined
    if (!scannedThroughHash && !isMainnetCache) {
      throw new Error('Invalid or incomplete cache checkpoint.')
    }

    const deploymentBlock = BigInt(envelope.deploymentBlock)
    const scannedThroughBlock = BigInt(envelope.scannedThroughBlock)
    if (deploymentBlock > scannedThroughBlock) throw new Error('Invalid cache block coverage.')
    const deploymentTimestamp = envelope.deploymentTimestamp
    const validDeploymentTimestamp = typeof deploymentTimestamp === 'number'
      && Number.isSafeInteger(deploymentTimestamp)
      && deploymentTimestamp > 0
      ? deploymentTimestamp
      : undefined
    const storedBlockRange = isDecimal(envelope.adaptiveBlockRange)
      ? BigInt(envelope.adaptiveBlockRange)
      : INITIAL_LOG_BLOCK_RANGE
    const adaptiveBlockRange = storedBlockRange < 1n
      ? INITIAL_LOG_BLOCK_RANGE
      : storedBlockRange > MAX_LOG_BLOCK_RANGE
        ? MAX_LOG_BLOCK_RANGE
        : storedBlockRange

    const records: OnchainDistributionRecord[] = []
    const recordIds = new Set<string>()
    for (const item of envelope.records) {
      const record = validateCachedRecord(
        item,
        options,
        deploymentBlock,
        scannedThroughBlock,
        envelope.verificationVersion === 1,
      )
      if (!record || recordIds.has(record.id)) throw new Error('Invalid cached distribution record.')
      recordIds.add(record.id)
      records.push(record)
    }
    const storedVerifiedHashes = envelope.verifiedTransactionHashes ?? []
    if (
      !Array.isArray(storedVerifiedHashes)
      || !storedVerifiedHashes.every(isHash)
    ) throw new Error('Invalid cached transaction verification checkpoint.')
    const verifiedTransactionHashes = [...new Map(
      storedVerifiedHashes.map((hash) => [hash.toLowerCase(), hash]),
    ).values()]
    const lastSyncedAt = typeof envelope.lastSyncedAt === 'number'
      && Number.isSafeInteger(envelope.lastSyncedAt)
      && envelope.lastSyncedAt > 0
      ? envelope.lastSyncedAt
      : undefined
    const storedPendingReceipts = envelope.pendingReceipts ?? []
    if (!Array.isArray(storedPendingReceipts)) throw new Error('Invalid cached receipt retry list.')
    const pendingReceipts = storedPendingReceipts.map((item) =>
      validatePendingReceipt(item, options, deploymentBlock, scannedThroughBlock),
    )
    if (pendingReceipts.some((event) => !event)) throw new Error('Invalid cached receipt retry event.')
    const validPendingReceipts = pendingReceipts.filter(
      (event): event is PendingReceiptEvent => event !== undefined,
    )
    const receiptRetryStates = readReceiptRetryStates(envelope.receiptRetryStates)

    return {
      snapshot: {
        records,
        ...(verifiedTransactionHashes.length === 0 ? {} : { verifiedTransactionHashes }),
        ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
        ...(validPendingReceipts.length === 0
          ? {}
          : {
            pendingReceipts: validPendingReceipts,
            unverifiedReceipts: validPendingReceipts.map((event) => ({
              txHash: event.transactionHash,
              blockNumber: event.blockNumber,
              message: 'A transaction receipt is unavailable; Analytics will retry it during synchronization.',
            })),
          }),
        adaptiveBlockRange,
        ...(discoveryCheckpoint === undefined ? {} : { discoveryCheckpoint }),
        ...(discoveryComplete ? { discoveryComplete: true } : {}),
        coverage: {
          deploymentBlock,
          ...(validDeploymentTimestamp === undefined ? {} : { deploymentTimestamp: validDeploymentTimestamp }),
          scannedThroughBlock,
          ...(scannedThroughHash === undefined ? {} : { scannedThroughHash }),
        },
      },
      verified: envelope.verificationVersion === 1,
      receiptRetryStates,
      ...(deploymentTimestamp !== undefined && validDeploymentTimestamp === undefined
        ? { warning: 'The cached contract start date was invalid and will be re-derived during scanning.' }
        : !discoveryCheckpointValid
          ? { warning: 'The cached Zerion checkpoint was invalid; Mainnet history will be rediscovered.' }
        : {}),
    }
  } catch {
    try {
      storage.removeItem(key)
    } catch {
      return { warning: 'A saved analytics checkpoint was invalid and could not be cleared; a full scan will be performed.' }
    }
    return { warning: 'A saved analytics checkpoint was invalid and has been discarded; a full scan will be performed.' }
  }
}

export function readLiveOnchainScanCache(
  options: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'networkName' | 'payer'>,
): OnchainCacheReadResult {
  const cached = scanCaches.get(cacheKey(options))
  if (!cached || cached.records.some((record) => !isLiveVerifiedDistributionRecord(record))) return {}

  return {
    snapshot: {
      records: cached.records,
      ...(cached.verifiedTransactionHashes === undefined
        ? {}
        : { verifiedTransactionHashes: cached.verifiedTransactionHashes }),
      ...(cached.lastSyncedAt === undefined ? {} : { lastSyncedAt: cached.lastSyncedAt }),
      ...(cached.pendingRecords.length === 0 && cached.pendingReceipts.length === 0
        ? {}
        : {
          unverifiedReceipts: [
            ...cached.pendingRecords.map((record) => ({
              txHash: record.txHash,
              blockNumber: record.blockNumber,
              message: 'A transaction receipt is unavailable; Analytics will retry it during synchronization.',
            })),
            ...cached.pendingReceipts.map((event) => ({
              txHash: event.transactionHash,
              blockNumber: event.blockNumber,
              message: 'A transaction receipt is unavailable; Analytics will retry it during synchronization.',
            })),
          ],
          pendingReceipts: cached.pendingReceipts,
        }),
      adaptiveBlockRange: cached.adaptiveBlockRange,
      ...(cached.discoveryCheckpoint === undefined
        ? {}
        : { discoveryCheckpoint: cached.discoveryCheckpoint }),
      ...(cached.discoveryComplete ? { discoveryComplete: true } : {}),
      coverage: {
        deploymentBlock: cached.deploymentBlock,
        ...(cached.deploymentTimestamp === undefined
          ? {}
          : { deploymentTimestamp: cached.deploymentTimestamp }),
        scannedThroughBlock: cached.scannedThroughBlock,
        scannedThroughHash: cached.scannedThroughHash,
      },
    },
  }
}

function persistOnchainScanCache(
  options: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'payer'>,
  snapshot: OnchainScanResult,
  receiptRetryStates: Map<string, ReceiptRetryState>,
): string | undefined {
  const storage = browserStorage()
  if (!storage) return 'Browser storage is unavailable; this scan will not persist between visits.'
  const { deploymentBlock, scannedThroughBlock, scannedThroughHash } = snapshot.coverage
  const discoveryComplete = options.chainId === ARC_MAINNET_CHAIN_ID
    && snapshot.discoveryComplete === true
  const lastSyncedAt = snapshot.lastSyncedAt
  if (!scannedThroughHash && !discoveryComplete) {
    return 'The scan checkpoint has no verified block hash and was not cached.'
  }

  try {
    storage.setItem(cacheKey(options), JSON.stringify({
      version: CACHE_VERSION,
      verificationVersion: 1,
      complete: true,
      chainId: options.chainId,
      contractAddress: normalizedAddress(options.contractAddress),
      payer: normalizedAddress(options.payer),
      deploymentBlock: deploymentBlock.toString(),
      ...(snapshot.coverage.deploymentTimestamp === undefined
        ? {}
        : { deploymentTimestamp: snapshot.coverage.deploymentTimestamp }),
      scannedThroughBlock: scannedThroughBlock.toString(),
      ...(scannedThroughHash === undefined ? {} : { scannedThroughHash }),
      ...(discoveryComplete
        ? {
          discoveryComplete: true,
          ...(snapshot.discoveryCheckpoint === undefined
            ? {}
            : { discoveryCheckpoint: snapshot.discoveryCheckpoint }),
        }
        : {}),
      adaptiveBlockRange: (snapshot.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE).toString(),
      ...(snapshot.verifiedTransactionHashes === undefined
        ? {}
        : { verifiedTransactionHashes: snapshot.verifiedTransactionHashes }),
      ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
      records: snapshot.records.map((record) => ({
        ...record,
        blockNumber: record.blockNumber.toString(),
      })),
      pendingReceipts: (snapshot.pendingReceipts ?? []).map((event) => ({
        ...event,
        blockNumber: event.blockNumber.toString(),
      })),
      receiptRetryStates: Object.fromEntries(receiptRetryStates),
    }))
    return undefined
  } catch {
    return 'Browser storage could not save the verified checkpoint; future visits may require a full scan.'
  }
}

function errorText(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      const record = current as Error & { shortMessage?: unknown; details?: unknown }
      for (const key of ['shortMessage', 'details', 'message'] as const) {
        if (typeof record[key] === 'string') parts.push(record[key])
      }
      current = 'cause' in current ? current.cause : undefined
    } else if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      for (const key of ['shortMessage', 'details', 'message']) {
        if (typeof record[key] === 'string') parts.push(record[key])
      }
      current = record.cause
    } else {
      parts.push(String(current))
      break
    }
  }
  return parts.filter((part) => part.trim()).join(' | ') || 'Unknown RPC error.'
}

function getReceiptClients(client: PublicClient): PublicClient[] {
  const cached = fallbackReceiptClients.get(client)
  if (cached) return cached

  const chain = client.chain
  const urls = chain?.rpcUrls.default.http ?? []
  const clients = [
    client,
    ...urls.slice(1).map((url) => createPublicClient({
      chain,
      transport: http(url, { retryCount: 0, timeout: RPC_TIMEOUT_MS }),
    })),
  ]
  fallbackReceiptClients.set(client, clients)
  return clients
}

function isBatchUnsupportedError(error: unknown): boolean {
  const message = errorText(error).toLowerCase()
  return message.includes('invalid request')
    || (message.includes('batch')
      && (message.includes('unsupported') || message.includes('not supported')))
}

async function getTransactionReceiptWithFallback(
  client: PublicClient,
  hash: Hash,
  contractAddress: Address,
): Promise<Awaited<ReturnType<PublicClient['getTransactionReceipt']>>> {
  const providers = getReceiptClients(client)
  const failures: string[] = []
  for (const provider of providers) {
    try {
      return await requestWithRetry(
        'Reading an ArcSplit transaction receipt',
        () => provider.getTransactionReceipt({ hash }),
        { method: 'eth_getTransactionReceipt', contractAddress },
      )
    } catch (error) {
      failures.push(redactTelemetryText(errorText(error)))
    }
  }

  throw new ReceiptLookupUnavailableError(
    `Receipt ${hash} is unavailable from ${providers.length} configured Arc RPC endpoint(s). ${failures.join(' | ')}`,
  )
}

type ReceiptBatchOutcome =
  | { receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>> }
  | { error: ReceiptLookupUnavailableError }

async function getTransactionReceiptsWithFallback(
  client: PublicClient,
  hashes: Hash[],
  contractAddress: Address,
): Promise<Map<string, ReceiptBatchOutcome>> {
  const uniqueHashes = [...new Map(hashes.map((hash) => [hash.toLowerCase(), hash])).values()]
  const receipts = new Map<string, Awaited<ReturnType<PublicClient['getTransactionReceipt']>>>()
  const failures = new Map<string, unknown>()
  const pending = new Set(uniqueHashes)

  try {
    await requestWithRetry(
      'Reading ArcSplit transaction receipts',
      async () => {
        const batchHashes = [...pending]
        const outcomes = await Promise.allSettled(
          batchHashes.map((hash) => client.getTransactionReceipt({ hash })),
        )
        let retryError: unknown

        outcomes.forEach((outcome, index) => {
          const hash = batchHashes[index]
          if (!hash) return
          if (outcome.status === 'fulfilled') {
            receipts.set(hash.toLowerCase(), outcome.value)
            pending.delete(hash)
            failures.delete(hash.toLowerCase())
          } else {
            failures.set(hash.toLowerCase(), outcome.reason)
            if (isTransientRpcError(outcome.reason)) retryError ??= outcome.reason
            else if (!isBatchUnsupportedError(outcome.reason)) pending.delete(hash)
          }
        })

        if (retryError !== undefined) {
          throw retryError instanceof Error ? retryError : new Error(errorText(retryError))
        }
      },
      {
        method: 'eth_getTransactionReceipt',
        contractAddress,
        batchSize: uniqueHashes.length,
      },
    )
  } catch (error) {
    for (const hash of pending) {
      if (!failures.has(hash.toLowerCase())) failures.set(hash.toLowerCase(), error)
    }
  }

  for (const hash of [...pending]) {
    if (!isBatchUnsupportedError(failures.get(hash.toLowerCase()))) continue
    try {
      const receipt = await requestWithRetry(
        'Reading an ArcSplit transaction receipt without batching',
        () => client.getTransactionReceipt({ hash }),
        { method: 'eth_getTransactionReceipt', contractAddress },
      )
      receipts.set(hash.toLowerCase(), receipt)
      failures.delete(hash.toLowerCase())
      pending.delete(hash)
    } catch (error) {
      failures.set(hash.toLowerCase(), error)
    }
  }

  const fallbackProviders = getReceiptClients(client).slice(1)
  for (const hash of pending) {
    for (const provider of fallbackProviders) {
      try {
        const receipt = await requestWithRetry(
          'Reading an ArcSplit transaction receipt',
          () => provider.getTransactionReceipt({ hash }),
          { method: 'eth_getTransactionReceipt', contractAddress },
        )
        receipts.set(hash.toLowerCase(), receipt)
        failures.delete(hash.toLowerCase())
        break
      } catch (error) {
        failures.set(hash.toLowerCase(), error)
      }
    }
  }

  const outcomes = new Map<string, ReceiptBatchOutcome>()
  for (const hash of uniqueHashes) {
    const key = hash.toLowerCase()
    const receipt = receipts.get(key)
    if (receipt) {
      outcomes.set(key, { receipt })
      continue
    }
    const failure = failures.get(key)
    outcomes.set(key, {
      error: new ReceiptLookupUnavailableError(
        `Receipt ${hash} is unavailable from ${fallbackProviders.length + 1} configured Arc RPC endpoint(s). ${redactTelemetryText(errorText(failure))}`,
      ),
    })
  }
  return outcomes
}

type ReceiptRequestCache = Map<string, ReturnType<typeof getTransactionReceiptWithFallback>>
type BlockRequestCache = Map<bigint, Promise<{ timestamp: bigint; hash: Hash }>>

function cachedReceiptRequest(
  requests: ReceiptRequestCache,
  client: PublicClient,
  hash: Hash,
  contractAddress: Address,
): ReturnType<typeof getTransactionReceiptWithFallback> {
  const key = hash.toLowerCase()
  let request = requests.get(key)
  if (!request) {
    request = getTransactionReceiptWithFallback(client, hash, contractAddress)
    requests.set(key, request)
  }
  return request
}

async function cachedReceiptBatchRequest(
  requests: ReceiptRequestCache,
  client: PublicClient,
  hashes: Hash[],
  contractAddress: Address,
  chainId: number,
): Promise<void> {
  if (chainId !== ARC_MAINNET_CHAIN_ID) return

  const missingHashes = [...new Map(hashes
    .filter((hash) => !requests.has(hash.toLowerCase()))
    .map((hash) => [hash.toLowerCase(), hash])).values()]
  if (missingHashes.length === 0) return

  const outcomes = await getTransactionReceiptsWithFallback(client, missingHashes, contractAddress)
  for (const hash of missingHashes) {
    const outcome = outcomes.get(hash.toLowerCase())
    if (!outcome) {
      throw new Error('The Arc RPC returned no result for a batched receipt request.')
    }
    requests.set(hash.toLowerCase(), Promise.resolve(outcome).then((result) => {
      if ('error' in result) throw result.error
      return result.receipt
    }))
  }
}

function cachedBlockRequest(
  requests: BlockRequestCache,
  client: PublicClient,
  blockNumber: bigint,
  contractAddress: Address,
  operation: string,
): Promise<{ timestamp: bigint; hash: Hash }> {
  let request = requests.get(blockNumber)
  if (!request) {
    request = requestWithRetry(operation, () =>
      client.getBlock({ blockNumber }),
    {
      method: 'eth_getBlockByNumber',
      contractAddress,
      blockNumber,
    }).then(({ timestamp, hash }) => ({ timestamp, hash }))
    requests.set(blockNumber, request)
  }
  return request
}

async function withRpcRequestLimit<T>(request: (contended: boolean) => Promise<T>): Promise<T> {
  let contended = false
  await new Promise<void>((resolve) => {
    if (activeRpcRequests < RPC_MAX_CONCURRENT_REQUESTS) {
      activeRpcRequests += 1
      resolve()
    } else {
      queuedRpcRequests.push(() => {
        activeRpcRequests += 1
        contended = true
        resolve()
      })
    }
  })

  try {
    return await request(contended)
  } finally {
    activeRpcRequests -= 1
    queuedRpcRequests.shift()?.()
  }
}

async function waitForRpcRequestStart(
  contended: boolean,
  logThrottle?: LogRpcThrottle,
): Promise<void> {
  const now = Date.now()
  const startAt = Math.max(
    rpcCooldownUntil,
    logThrottle?.retryAt ?? 0,
    logThrottle?.nextRequestAt ?? 0,
    contended ? nextRpcRequestAt : now,
  )
  if (startAt > now) {
    await new Promise((resolve) => setTimeout(resolve, startAt - now))
  }
  const startedAt = Date.now()
  if (logThrottle) logThrottle.nextRequestAt = startedAt + RPC_MIN_REQUEST_INTERVAL_MS
  nextRpcRequestAt = startedAt + RPC_QUEUED_REQUEST_INTERVAL_MS
}

function rpcErrorStatus(error: unknown): number | undefined {
  const visited = new Set<object>()
  let current = error

  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current)
    const record = current as Record<string, unknown>
    if (typeof record.status === 'number') return record.status
    current = record.cause
  }

  return undefined
}

function retryAfterMilliseconds(error: unknown): number | undefined {
  const visited = new Set<object>()
  let current = error

  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current)
    const record = current as Record<string, unknown>
    const headers = record.headers
    let value: string | null | undefined

    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      value = headers.get('Retry-After')
    } else if (
      typeof headers === 'object'
      && headers !== null
      && 'get' in headers
      && typeof headers.get === 'function'
    ) {
      const getHeader = headers.get as (name: string) => string | null
      value = getHeader.call(headers, 'Retry-After')
    }

    if (value) {
      const seconds = Number(value.trim())
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000
      const retryAt = Date.parse(value)
      if (Number.isFinite(retryAt)) return Math.max(0, retryAt - Date.now())
    }

    current = record.cause
  }

  return undefined
}

function retryDelayMilliseconds(
  error: unknown,
  attempt: number,
  rateLimitAttempt = attempt,
): number | undefined {
  const retryAfter = retryAfterMilliseconds(error)

  const rateLimited = isRateLimitError(error)
  const backoff = Math.min(
    rateLimited ? RPC_RATE_LIMIT_RETRY_MAX_DELAY_MS : RPC_RETRY_MAX_DELAY_MS,
    (rateLimited ? RPC_RATE_LIMIT_RETRY_BASE_DELAY_MS : RPC_RETRY_BASE_DELAY_MS)
      * (2 ** ((rateLimited ? rateLimitAttempt : attempt) - 1)),
  )
  const jitteredBackoff = Math.floor(backoff * (0.5 + Math.random() * 0.5))
  return Math.max(jitteredBackoff, retryAfter ?? 0)
}

function isRateLimitError(error: unknown): boolean {
  if (rpcErrorStatus(error) === 429) return true
  const visited = new Set<object>()
  let current = error
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current)
    const record = current as Record<string, unknown>
    if (
      record.code === -32005
      && typeof record.message === 'string'
      && record.message.trim().toLowerCase() === 'rate limit exceeded'
    ) {
      return true
    }
    current = record.cause
  }
  const message = errorText(error).toLowerCase()
  return ['rate limit', 'too many requests', 'http 429', '429'].some((phrase) =>
    message.includes(phrase),
  )
}

function isRangeLimitError(error: unknown): boolean {
  const message = errorText(error).toLowerCase()
  const explicitRangeLimit = [
    'request exceeds defined limit',
    'exceeds the defined limit',
    'block range',
    'range limit',
    'range too large',
    'requested range',
    'too many results',
    'response size',
    'max results',
    'maximum block',
  ].some((phrase) => message.includes(phrase))
  return explicitRangeLimit || (
    !isRateLimitError(error) && message.includes('limit exceeded')
  )
}

function isTransientRpcError(error: unknown): boolean {
  if (error instanceof TransactionReceiptNotFoundError) return true
  const status = rpcErrorStatus(error)
  if (status !== undefined && [429, 502, 503, 504].includes(status)) return true

  const message = errorText(error).toLowerCase()
  return [
    'fetch failed',
    'failed to fetch',
    'network error',
    'network request failed',
    'connection',
    'timed out',
    'timeout',
    'rate limit',
    'too many requests',
    'temporarily unavailable',
    'service unavailable',
    'bad gateway',
    'gateway timeout',
    'connection reset',
    'connection refused',
    'socket',
    'econnreset',
    'etimedout',
    '429',
    '502',
    '503',
    '504',
    'http 429',
    'http 502',
    'http 503',
    'http 504',
  ].some((phrase) => message.includes(phrase))
}

interface RpcDiagnosticContext {
  method: string
  contractAddress: Address
  endpointKey?: string
  blockNumber?: bigint
  fromBlock?: bigint
  toBlock?: bigint
  batchSize?: number
}

function logRpcDiagnostic(
  context: RpcDiagnosticContext,
  attempt: number,
  durationMs: number,
  error?: unknown,
  failed = false,
): void {
  if (!import.meta.env.DEV) return

  const details = {
    method: context.method,
    contractAddress: context.contractAddress,
    ...(context.blockNumber === undefined ? {} : { blockNumber: context.blockNumber.toString() }),
    ...(context.fromBlock === undefined ? {} : { fromBlock: context.fromBlock.toString() }),
    ...(context.toBlock === undefined ? {} : { toBlock: context.toBlock.toString() }),
    ...(context.batchSize === undefined ? {} : { batchSize: context.batchSize }),
    attempt,
    durationMs,
    ...(failed ? { error: redactTelemetryText(errorText(error)).slice(0, 300) } : {}),
  }
  if (failed) {
    console.warn('[ArcSplit analytics RPC]', details)
  } else {
    console.debug('[ArcSplit analytics RPC]', details)
  }
}

function logAnalyticsTiming(
  event: string,
  startedAt: number,
  details: Record<string, number | boolean> = {},
): void {
  if (!import.meta.env.DEV) return
  console.debug('[ArcSplit analytics timing]', {
    event,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    ...details,
  })
}

async function requestWithRetry<T>(
  operation: string,
  request: () => Promise<T>,
  diagnostics?: RpcDiagnosticContext,
): Promise<T> {
  return withRpcRequestLimit(async (contended) => {
    const logThrottle = diagnostics?.method === 'eth_getLogs'
      ? logRpcThrottles.get(diagnostics.endpointKey ?? 'default')
        ?? { retryAt: 0, nextRequestAt: 0, consecutiveRateLimits: 0 }
      : undefined
    for (let attempt = 1; attempt <= RPC_MAX_ATTEMPTS; attempt += 1) {
      let timeout: ReturnType<typeof setTimeout> | undefined
      await waitForRpcRequestStart(contended, logThrottle)
      const startedAt = Date.now()
      try {
        const result = await Promise.race([
          request(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error(`${operation} timed out after ${RPC_TIMEOUT_MS / 1_000} seconds.`)),
              RPC_TIMEOUT_MS,
            )
          }),
        ])
        if (diagnostics) logRpcDiagnostic(diagnostics, attempt, Date.now() - startedAt)
        if (logThrottle) {
          logThrottle.consecutiveRateLimits = Math.max(0, logThrottle.consecutiveRateLimits - 1)
          if (logThrottle.retryAt <= Date.now()) logThrottle.retryAt = 0
          logRpcThrottles.set(diagnostics?.endpointKey ?? 'default', logThrottle)
        }
        return result
      } catch (error) {
        if (diagnostics) logRpcDiagnostic(diagnostics, attempt, Date.now() - startedAt, error, true)
        const rangeLimited = isRangeLimitError(error)
        const rateLimited = isRateLimitError(error)
        const singleBlockLogRequest = diagnostics?.method === 'eth_getLogs'
          && diagnostics.fromBlock !== undefined
          && diagnostics.fromBlock === diagnostics.toBlock
        if (rangeLimited && !(singleBlockLogRequest && rateLimited)) throw error

        if (rateLimited && logThrottle) logThrottle.consecutiveRateLimits += 1
        const retryDelay = retryDelayMilliseconds(
          error,
          attempt,
          logThrottle?.consecutiveRateLimits ?? attempt,
        )
        if (rateLimited) {
          const retryAfter = retryAfterMilliseconds(error)
          const cooldown = retryDelay ?? retryAfter ?? RPC_RETRY_BASE_DELAY_MS
          if (logThrottle) {
            logThrottle.retryAt = Math.max(logThrottle.retryAt, Date.now() + cooldown)
            logRpcThrottles.set(diagnostics?.endpointKey ?? 'default', logThrottle)
          } else {
            rpcCooldownUntil = Math.max(rpcCooldownUntil, Date.now() + cooldown)
          }
        }
        if (attempt === RPC_MAX_ATTEMPTS || !isTransientRpcError(error)) {
          if (rateLimited) {
            throw new RpcRateLimitError(
              'The Arc RPC is temporarily rate limited. Please try again shortly.',
              Math.max(
                rpcCooldownUntil,
                logThrottle?.retryAt ?? 0,
                Date.now() + RPC_RATE_LIMIT_SCAN_COOLDOWN_MS,
              ),
            )
          }
          if (error instanceof TransactionReceiptNotFoundError) throw error
          throw new Error(`${operation} failed.`)
        }
        const delay = retryDelay ?? retryDelayMilliseconds(error, attempt)
        if (delay === undefined) {
          if (rateLimited) {
            throw new RpcRateLimitError(
              'The Arc RPC is temporarily rate limited. Please try again shortly.',
              Math.max(
                rpcCooldownUntil,
                logThrottle?.retryAt ?? 0,
                Date.now() + RPC_RATE_LIMIT_SCAN_COOLDOWN_MS,
              ),
            )
          }
          if (error instanceof TransactionReceiptNotFoundError) throw error
          throw new Error(`${operation} failed.`)
        }
        await new Promise((resolve) => setTimeout(resolve, delay))
      } finally {
        if (timeout !== undefined) clearTimeout(timeout)
      }
    }
    throw new Error(`${operation} failed.`)
  })
}

async function findDeploymentBlock(
  client: PublicClient,
  chainId: number,
  contractAddress: Address,
  latestBlock: bigint,
): Promise<bigint> {
  const key = `${chainId}:${normalizedAddress(contractAddress)}`
  const cached = deploymentBlocks.get(key)
  if (cached !== undefined && cached <= latestBlock
    && await validateDeploymentBlockHint(client, contractAddress, cached)) {
    return cached
  }
  if (cached !== undefined) deploymentBlocks.delete(key)

  const latestCode = await requestWithRetry('Reading ArcSplit contract code', () =>
    client.getBytecode({
      address: contractAddress,
      blockNumber: latestBlock,
    }), { method: 'eth_getCode', contractAddress, blockNumber: latestBlock })
  if (!latestCode || latestCode === '0x') {
    throw new Error(`No ArcSplit contract code was found at ${contractAddress} on this network.`)
  }

  let low = 0n
  let high = latestBlock
  try {
    while (low < high) {
      const middle = (low + high) / 2n
      const code = await requestWithRetry('Checking the ArcSplit deployment block', () =>
        client.getBytecode({
          address: contractAddress,
          blockNumber: middle,
        }), { method: 'eth_getCode', contractAddress, blockNumber: middle })
      if (code && code !== '0x') high = middle
      else low = middle + 1n
    }
  } catch (error) {
    if (error instanceof RpcRateLimitError) throw error
    throw new Error(
      `The RPC could not read historical contract state to find the ArcSplit deployment block. ${errorText(error)}`,
    )
  }

  deploymentBlocks.set(key, low)
  return low
}

async function validateDeploymentBlockHint(
  client: PublicClient,
  contractAddress: Address,
  candidate: bigint,
): Promise<boolean> {
  const codeAtCandidate = await requestWithRetry('Validating the saved ArcSplit deployment block', () =>
    client.getBytecode({ address: contractAddress, blockNumber: candidate }),
  { method: 'eth_getCode', contractAddress, blockNumber: candidate })
  if (!codeAtCandidate || codeAtCandidate === '0x') return false
  if (candidate === 0n) return true
  const codeBeforeCandidate = await requestWithRetry('Validating the saved ArcSplit deployment block', () =>
    client.getBytecode({ address: contractAddress, blockNumber: candidate - 1n }),
  { method: 'eth_getCode', contractAddress, blockNumber: candidate - 1n })
  return !codeBeforeCandidate || codeBeforeCandidate === '0x'
}

export function verifyDistributionReceipt(
  eventLog: EventLog,
  receipt: ReceiptForVerification,
  block: { timestamp: bigint; hash: Hash },
  expectedPayer: Address,
  network: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'networkName'>,
): OnchainDistributionRecord {
  if (!isAddress(eventLog.address) || normalizedAddress(eventLog.address) !== normalizedAddress(network.contractAddress)) {
    throw new Error('The Distributed event came from an unexpected contract address.')
  }
  if (
    !eventLog.transactionHash
    || eventLog.blockNumber === null
    || eventLog.blockHash === null
    || eventLog.logIndex === null
  ) {
    throw new Error('The Distributed event is missing its transaction, block, or log reference.')
  }
  const eventLogIndex = eventLog.logIndex

  const distributed = decodeEventLog({
    abi: [distributedEvent],
    data: eventLog.data,
    topics: eventLog.topics,
    strict: true,
  })
  if (normalizedAddress(distributed.args.payer) !== normalizedAddress(expectedPayer)) {
    throw new Error('The Distributed event payer did not match the connected wallet.')
  }
  if (receipt.status !== 'success') {
    throw new Error(`Transaction ${eventLog.transactionHash} did not have a successful receipt.`)
  }
  if (
    receipt.transactionHash.toLowerCase() !== eventLog.transactionHash.toLowerCase()
    || receipt.blockNumber !== eventLog.blockNumber
    || receipt.blockHash.toLowerCase() !== eventLog.blockHash.toLowerCase()
    || receipt.blockHash.toLowerCase() !== block.hash.toLowerCase()
  ) {
    throw new Error(`The receipt for ${eventLog.transactionHash} did not match its canonical ArcSplit block.`)
  }
  const isActiveMainnet = network.chainId === ARC_MAINNET_CHAIN_ID
    && normalizedAddress(network.contractAddress)
      === normalizedAddress(ARCSPLIT_MAINNET_ANALYTICS_ADDRESS)
  if (
    isActiveMainnet
    && (
      !receipt.from
      || receipt.from.toLowerCase() !== expectedPayer.toLowerCase()
      || !receipt.to
      || receipt.to.toLowerCase() !== network.contractAddress.toLowerCase()
    )
  ) {
    throw new Error(`The transaction for ${eventLog.transactionHash} did not match the connected wallet and ArcSplit contract.`)
  }
  const receiptDistributedLogs = receipt.logs.filter(
    (log) =>
      normalizedAddress(log.address) === normalizedAddress(network.contractAddress)
      && log.topics[0]?.toLowerCase() === distributedTopic.toLowerCase(),
  )
  const receiptEvent = receiptDistributedLogs.find((log) => log.logIndex === eventLogIndex)
  if (
    !receiptEvent
    || receiptEvent.data.toLowerCase() !== eventLog.data.toLowerCase()
    || receiptEvent.topics.length !== eventLog.topics.length
    || receiptEvent.topics.some((topic, index) => topic.toLowerCase() !== eventLog.topics[index]?.toLowerCase())
  ) {
    throw new Error(`The receipt for ${eventLog.transactionHash} did not contain the scanned Distributed event.`)
  }
  if (distributed.args.totalAmount <= 0n || distributed.args.recipientCount <= 0n || distributed.args.recipientCount > 50n) {
    throw new Error(`The Distributed event for ${eventLog.transactionHash} contains invalid totals.`)
  }

  const recipients: Array<{ address: Address; amountRaw: string }> = []
  const recipientSet = new Set<string>()
  const previousDistributedIndex = receiptDistributedLogs.reduce(
    (previous, log) => log.logIndex < eventLogIndex && log.logIndex > previous ? log.logIndex : previous,
    -1,
  )
  const payoutLogs = receipt.logs
    .filter((log) =>
      log.logIndex > previousDistributedIndex
      && log.logIndex < eventLogIndex
      && normalizedAddress(log.address) === normalizedAddress(network.contractAddress)
      && log.topics[0]?.toLowerCase() === recipientPayoutTopic.toLowerCase(),
    )
    .sort((first, second) => first.logIndex - second.logIndex)
  for (const log of payoutLogs) {
    if (
      normalizedAddress(log.address) !== normalizedAddress(network.contractAddress)
      || log.topics[0]?.toLowerCase() !== recipientPayoutTopic.toLowerCase()
    ) continue
    const [topic0, ...remainingTopics] = log.topics
    if (!topic0) continue
    const topics: [Hex, ...Hex[]] = [topic0, ...remainingTopics]

    const payout = decodeEventLog({
      abi: [recipientPayoutEvent],
      data: log.data,
      topics,
      strict: true,
    })
    const recipient = getAddress(payout.args.recipient)
    if (payout.args.amount <= 0n || recipientSet.has(normalizedAddress(recipient))) {
      throw new Error(`The payout events for ${eventLog.transactionHash} contain an invalid recipient.`)
    }
    recipientSet.add(normalizedAddress(recipient))
    recipients.push({ address: recipient, amountRaw: payout.args.amount.toString() })
  }

  const paidTotal = recipients.reduce((total, recipient) => total + BigInt(recipient.amountRaw), 0n)
  if (
    BigInt(recipients.length) !== distributed.args.recipientCount
    || paidTotal !== distributed.args.totalAmount
  ) {
    throw new Error(`The payout events for ${eventLog.transactionHash} did not reconcile with Distributed.`)
  }

  const createdAt = Number(block.timestamp * 1_000n)
  if (!Number.isSafeInteger(createdAt)) {
    throw new Error(`The block timestamp for ${eventLog.transactionHash} is outside the supported range.`)
  }

  return markLiveVerifiedDistributionRecord({
    id: `${network.chainId}:${eventLog.transactionHash.toLowerCase()}:${eventLog.logIndex}`,
    chainId: network.chainId,
    contractAddress: network.contractAddress,
    networkName: network.networkName,
    payer: getAddress(distributed.args.payer),
    txHash: eventLog.transactionHash,
    blockNumber: eventLog.blockNumber,
    blockHash: eventLog.blockHash,
    logIndex: eventLogIndex,
    createdAt,
    totalRaw: distributed.args.totalAmount.toString(),
    recipients,
    status: 'success',
    verificationStatus: 'receipt-verified',
    verificationEvidence: {
      receiptStatus: receipt.status,
      transactionHash: receipt.transactionHash,
      blockNumber: receipt.blockNumber.toString(),
      blockHash: receipt.blockHash,
      ...(receipt.from === undefined ? {} : { from: receipt.from }),
      to: receipt.to,
      blockTimestamp: block.timestamp.toString(),
      logs: receipt.logs.map((log) => ({
        address: log.address,
        data: log.data,
        logIndex: log.logIndex,
        topics: [...log.topics],
      })),
    },
  })
}

export async function verifyHistoryDistributionReceipt(
  client: PublicClient,
  entry: SplitHistoryEntry,
  expectedPayer: Address,
  networkName: string,
): Promise<OnchainDistributionRecord> {
  const savedContractAddress = entry.contractAddress
  if (entry.status === 'failed') {
    throw new Error('A PDF receipt is available only for successful distributions.')
  }
  if (!savedContractAddress || !isAddress(savedContractAddress) || !isAddress(expectedPayer)) {
    throw new Error('The saved payer or ArcSplit contract address is missing or invalid.')
  }
  const network = getArcNetwork(entry.chainId)
  if (!network) throw new Error('The saved transaction network is not supported.')
  if (!network.analyticsContractAddresses.some((address) =>
    normalizedAddress(address) === normalizedAddress(savedContractAddress),
  )) {
    throw new Error('The saved contract is not a configured ArcSplit deployment for this network.')
  }
  if (client.chain?.id !== entry.chainId) {
    throw new Error('Connect to the transaction network to verify this distribution.')
  }

  const [transaction, rawReceipt] = await Promise.all([
    client.getTransaction({ hash: entry.txHash }),
    client.getTransactionReceipt({ hash: entry.txHash }),
  ])
  const contractAddress = getAddress(savedContractAddress)
  const payerAddress = getAddress(expectedPayer)
  if (transaction.hash.toLowerCase() !== entry.txHash.toLowerCase()) {
    throw new Error('The fetched transaction hash does not match the saved transaction.')
  }
  if (transaction.from.toLowerCase() !== payerAddress.toLowerCase()) {
    throw new Error('The transaction sender does not match the saved payer.')
  }
  if (!transaction.to || transaction.to.toLowerCase() !== contractAddress.toLowerCase()) {
    throw new Error('The transaction target does not match the saved ArcSplit contract.')
  }

  const receipt = receiptForVerification(rawReceipt)
  if (receipt.status !== 'success') {
    throw new Error('The on-chain transaction did not succeed.')
  }
  if (receipt.transactionHash.toLowerCase() !== entry.txHash.toLowerCase()) {
    throw new Error('The transaction receipt hash does not match the saved transaction.')
  }

  const payerTopic = `0x${payerAddress.slice(2).toLowerCase().padStart(64, '0')}`
  const distributionLogs = receipt.logs.filter((log) =>
    normalizedAddress(log.address) === normalizedAddress(contractAddress)
    && log.topics[0]?.toLowerCase() === distributedTopic.toLowerCase()
    && log.topics[1]?.toLowerCase() === payerTopic,
  )
  if (distributionLogs.length === 0) {
    throw new Error('No matching ArcSplit distribution event was found in the transaction receipt.')
  }

  const block = await client.getBlock({ blockNumber: receipt.blockNumber })
  const verifiedRecords = distributionLogs.map((log) =>
    verifyDistributionReceipt(
      eventLogFromReceipt(log, receipt),
      receipt,
      block,
      payerAddress,
      { chainId: entry.chainId, networkName, contractAddress },
    ),
  )
  if (!isDecimal(entry.totalRaw) || entry.recipients.length === 0) {
    throw new Error('The saved distribution total or recipient list is invalid.')
  }
  const savedTotal = BigInt(entry.totalRaw)
  const matchingRecord = verifiedRecords.find((record) =>
    BigInt(record.totalRaw) === savedTotal
    && record.recipients.length === entry.recipients.length
    && record.recipients.every((recipient, index) => {
      const savedRecipient = entry.recipients[index]
      return !!savedRecipient
        && isAddress(savedRecipient.address)
        && isDecimal(savedRecipient.amountRaw)
        && normalizedAddress(recipient.address) === normalizedAddress(savedRecipient.address)
        && BigInt(recipient.amountRaw) === BigInt(savedRecipient.amountRaw)
    }),
  )
  if (!matchingRecord) {
    throw new Error('The ArcSplit distribution events do not match the saved total, recipients, and amounts.')
  }
  return markLiveVerifiedDistributionRecord(matchingRecord)
}

function receiptForVerification(
  receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>,
): ReceiptForVerification {
  return {
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    from: receipt.from,
    logs: receipt.logs.map((log) => ({
      address: log.address,
      data: log.data,
      logIndex: log.logIndex,
      topics: log.topics,
    })),
    status: receipt.status,
    to: receipt.to,
    transactionHash: receipt.transactionHash,
  }
}

function eventLogFromReceipt(
  log: ReceiptLog,
  receipt: ReceiptForVerification,
): EventLog {
  const [topic, ...topics] = log.topics
  if (!topic) throw new Error('The ArcSplit receipt event is missing its signature topic.')
  return {
    address: log.address,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    logIndex: log.logIndex,
    transactionHash: receipt.transactionHash,
    data: log.data,
    topics: [topic, ...topics],
  }
}

function cachedRecordMatches(
  cached: OnchainDistributionRecord,
  verified: OnchainDistributionRecord,
): boolean {
  return cached.createdAt === verified.createdAt
    && cached.totalRaw === verified.totalRaw
    && cached.recipients.length === verified.recipients.length
    && cached.recipients.every((recipient, index) => {
      const verifiedRecipient = verified.recipients[index]
      return !!verifiedRecipient
        && normalizedAddress(recipient.address) === normalizedAddress(verifiedRecipient.address)
        && recipient.amountRaw === verifiedRecipient.amountRaw
    })
}

async function revalidateCachedRecords(
  client: PublicClient,
  records: OnchainDistributionRecord[],
  options: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'networkName' | 'payer'>,
  receiptRetryStates: Map<string, ReceiptRetryState>,
  onProgress?: OnchainScanOptions['onProgress'],
): Promise<{
  records: OnchainDistributionRecord[]
  pendingRecords: OnchainDistributionRecord[]
  unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']>
  modified: boolean
}> {
  if (records.length === 0) {
    return { records: [], pendingRecords: [], unverifiedReceipts: [], modified: false }
  }

  const receiptRequests: ReceiptRequestCache = new Map()
  const blockRequests: BlockRequestCache = new Map()

  let modified = false
  onProgress?.({
    phase: 'revalidating',
    blocksScanned: 0n,
    totalBlocks: 0n,
    receiptsChecked: 0,
    totalReceipts: records.length,
  })
  const results = await mapInBatches(
    records,
    RECEIPT_CONCURRENCY,
    async (cachedRecord) => {
      const retryState = receiptRetryState(receiptRetryStates, cachedRecord.txHash)
      if (!receiptRetryIsDue(receiptRetryStates, cachedRecord.txHash)) {
        return {
          kind: 'pending' as const,
          record: cachedRecord,
          message: retryState
            ? receiptRetryMessage(retryState.retryAfter)
            : 'Receipt lookup is cooling down after a temporary RPC failure.',
        }
      }

      let rawReceipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>
      try {
        rawReceipt = await cachedReceiptRequest(
          receiptRequests,
          client,
          cachedRecord.txHash,
          options.contractAddress,
        )
      } catch (error) {
        if (!(error instanceof ReceiptLookupUnavailableError)) throw error
        recordReceiptLookupFailure(receiptRetryStates, cachedRecord.txHash)
        return {
          kind: 'pending' as const,
          record: cachedRecord,
          message: error.message,
        }
      }
      receiptRetryStates.delete(cachedRecord.txHash.toLowerCase())
      const receipt = receiptForVerification(rawReceipt)
      if (
        receipt.transactionHash.toLowerCase() !== cachedRecord.txHash.toLowerCase()
        || receipt.blockNumber !== cachedRecord.blockNumber
        || receipt.blockHash.toLowerCase() !== cachedRecord.blockHash.toLowerCase()
      ) {
        throw new CachedRecordVerificationError('A cached distribution no longer matches its transaction receipt.')
      }

      const event = receipt.logs.find((log) =>
        log.logIndex === cachedRecord.logIndex
        && normalizedAddress(log.address) === normalizedAddress(options.contractAddress)
        && log.topics[0]?.toLowerCase() === distributedTopic.toLowerCase(),
      )
      if (!event) {
        throw new CachedRecordVerificationError('A cached distribution event is missing from its transaction receipt.')
      }

      const block = await cachedBlockRequest(
        blockRequests,
        client,
        receipt.blockNumber,
        options.contractAddress,
        'Revalidating a cached ArcSplit block',
      )
      let verified: OnchainDistributionRecord
      try {
        verified = verifyDistributionReceipt(
          eventLogFromReceipt(event, receipt),
          receipt,
          block,
          options.payer,
          options,
        )
      } catch (error) {
        throw new CachedRecordVerificationError(
          `A cached distribution did not match its original event and receipt. ${errorText(error)}`,
        )
      }

      if (verified.id !== cachedRecord.id) {
        throw new CachedRecordVerificationError('A cached distribution identifier did not match its receipt event.')
      }
      if (!cachedRecordMatches(cachedRecord, verified)) modified = true
      return { kind: 'verified' as const, record: verified }
    },
    () => {},
    (completed) => onProgress?.({
      phase: 'revalidating',
      blocksScanned: 0n,
      totalBlocks: 0n,
      receiptsChecked: completed,
      totalReceipts: records.length,
    }),
    async (batch) => {
      const dueHashes = batch
        .filter((record) => receiptRetryIsDue(receiptRetryStates, record.txHash))
        .map((record) => record.txHash)
      await cachedReceiptBatchRequest(
        receiptRequests,
        client,
        dueHashes,
        options.contractAddress,
        options.chainId,
      )
    },
  )

  const verifiedRecords: OnchainDistributionRecord[] = []
  const pendingRecords: OnchainDistributionRecord[] = []
  const unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']> = []
  for (const result of results) {
    if (result.kind === 'verified') {
      verifiedRecords.push(result.record)
    } else {
      pendingRecords.push(result.record)
      unverifiedReceipts.push({
        txHash: result.record.txHash,
        blockNumber: result.record.blockNumber,
        message: result.message,
      })
    }
  }
  return { records: verifiedRecords, pendingRecords, unverifiedReceipts, modified }
}

async function revalidatePendingReceipts(
  client: PublicClient,
  events: PendingReceiptEvent[],
  options: Pick<OnchainScanOptions, 'chainId' | 'contractAddress' | 'networkName' | 'payer'>,
  receiptRetryStates: Map<string, ReceiptRetryState>,
  onProgress?: OnchainScanOptions['onProgress'],
): Promise<{
  records: OnchainDistributionRecord[]
  pendingReceipts: PendingReceiptEvent[]
  unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']>
}> {
  if (events.length === 0) return { records: [], pendingReceipts: [], unverifiedReceipts: [] }

  const receiptRequests: ReceiptRequestCache = new Map()
  const blockRequests: BlockRequestCache = new Map()

  onProgress?.({
    phase: 'revalidating',
    blocksScanned: 0n,
    totalBlocks: 0n,
    receiptsChecked: 0,
    totalReceipts: events.length,
  })
  const results = await mapInBatches(
    events,
    RECEIPT_CONCURRENCY,
    async (event) => {
      const retryState = receiptRetryState(receiptRetryStates, event.transactionHash)
      if (!receiptRetryIsDue(receiptRetryStates, event.transactionHash)) {
        return {
          kind: 'pending' as const,
          event,
          message: retryState
            ? receiptRetryMessage(retryState.retryAfter)
            : 'Receipt lookup is cooling down after a temporary RPC failure.',
        }
      }

      try {
        const rawReceipt = await cachedReceiptRequest(
          receiptRequests,
          client,
          event.transactionHash,
          options.contractAddress,
        )
        receiptRetryStates.delete(event.transactionHash.toLowerCase())
        const receipt = receiptForVerification(rawReceipt)
        if (
          receipt.transactionHash.toLowerCase() !== event.transactionHash.toLowerCase()
          || receipt.blockNumber !== event.blockNumber
          || receipt.blockHash.toLowerCase() !== event.blockHash.toLowerCase()
        ) {
          throw new Error('The receipt no longer matches the indexed event reference.')
        }
        const matchingLog = receipt.logs.find((log) =>
          log.logIndex === event.logIndex
          && normalizedAddress(log.address) === normalizedAddress(event.address)
          && log.data.toLowerCase() === event.data.toLowerCase()
          && log.topics.length === event.topics.length
          && log.topics.every((topic, index) => topic.toLowerCase() === event.topics[index]?.toLowerCase()),
        )
        if (!matchingLog) throw new Error('The indexed event was not present in its transaction receipt.')

        const block = await cachedBlockRequest(
          blockRequests,
          client,
          event.blockNumber,
          options.contractAddress,
          'Reading an Arc transaction block',
        )
        const record = verifyDistributionReceipt(
          event,
          receipt,
          block,
          options.payer,
          options,
        )
        return { kind: 'verified' as const, record }
      } catch (error) {
        if (error instanceof ReceiptLookupUnavailableError) {
          recordReceiptLookupFailure(receiptRetryStates, event.transactionHash)
        }
        return {
          kind: 'pending' as const,
          event,
          message: redactTelemetryText(errorText(error)),
        }
      }
    },
    () => {},
    (completed) => onProgress?.({
      phase: 'revalidating',
      blocksScanned: 0n,
      totalBlocks: 0n,
      receiptsChecked: completed,
      totalReceipts: events.length,
    }),
    async (batch) => {
      const dueHashes = batch
        .filter((event) => receiptRetryIsDue(receiptRetryStates, event.transactionHash))
        .map((event) => event.transactionHash)
      await cachedReceiptBatchRequest(
        receiptRequests,
        client,
        dueHashes,
        options.contractAddress,
        options.chainId,
      )
    },
  )

  const records: OnchainDistributionRecord[] = []
  const pendingReceipts: PendingReceiptEvent[] = []
  const unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']> = []
  for (const result of results) {
    if (result.kind === 'verified') {
      records.push(result.record)
    } else {
      pendingReceipts.push(result.event)
      unverifiedReceipts.push({
        txHash: result.event.transactionHash,
        blockNumber: result.event.blockNumber,
        message: result.message,
      })
    }
  }
  return { records, pendingReceipts, unverifiedReceipts }
}

async function mapInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  mapper: (item: T) => Promise<R>,
  onBatchComplete: (completed: number) => void,
  onItemComplete?: (completed: number) => void,
  beforeBatch?: (batch: readonly T[]) => Promise<void>,
): Promise<R[]> {
  const results: R[] = []
  let completedItems = 0
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize)
    await beforeBatch?.(batch)
    results.push(...await Promise.all(batch.map(async (item) => {
      const result = await mapper(item)
      completedItems += 1
      onItemComplete?.(completedItems)
      return result
    })))
    onBatchComplete(results.length)
  }
  return results
}

interface MainnetDiscoveryPage {
  transactionHashes: string[]
  checkpoint: string | null
  nextCursor: string | null
  stale: boolean
}

const zerionRequestScheduler = createZerionRequestScheduler<MainnetDiscoveryPage>()
const ZERION_MAX_PAGES_PER_SCAN = 10_000
const TRANSACTION_HASH_PATTERN = /^0x[0-9a-f]{64}$/i

function logCursorValidationFailure(stage: string, cursor: unknown): void {
  if (!import.meta.env.DEV) return

  console.warn('[ArcSplit analytics] cursor validation failed', {
    stage,
    cursorLength: typeof cursor === 'string' ? cursor.length : null,
  })
}

function isValidDiscoveryCursor(cursor: unknown): cursor is string | null {
  return cursor === null || (typeof cursor === 'string' && cursor.length > 0)
}

async function fetchMainnetDiscoveryPage(
  payer: Address,
  checkpoint: Hash | undefined,
  cursor: string | undefined,
): Promise<MainnetDiscoveryPage> {
  const query = new URLSearchParams({
    address: payer,
    contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
  })
  if (checkpoint) query.set('checkpoint', checkpoint)
  if (cursor) query.set('cursor', cursor)

  const requestUrl = `/api/zerion-transactions?${query.toString()}`
  return zerionRequestScheduler.schedule(requestUrl, async () => {
    let response: Response
    try {
      response = await fetch(requestUrl, {
        headers: { Accept: 'application/json' },
      })
    } catch {
      throw new Error('Zerion transaction discovery could not be reached.')
    }
    if (response.status === 429) {
      throw new ZerionRateLimitError(
        response.headers.get('Retry-After'),
        response.headers.get('RateLimit-Org-Second-Reset'),
      )
    }
    if (!response.ok) {
      throw new Error(`Zerion transaction discovery failed with status ${response.status}.`)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new Error('Zerion transaction discovery returned an invalid response.')
    }
    if (!payload || typeof payload !== 'object') {
      throw new Error('Zerion transaction discovery returned an invalid response.')
    }
    const page = payload as Record<string, unknown>
    const nextCursor = page.nextCursor
    if (!isValidDiscoveryCursor(nextCursor)) {
      logCursorValidationFailure('api-response-nextCursor', nextCursor)
      throw new Error('Zerion transaction discovery returned an invalid page.')
    }
    if (
      !Array.isArray(page.transactionHashes)
      || !page.transactionHashes.every((hash) =>
        typeof hash === 'string' && TRANSACTION_HASH_PATTERN.test(hash))
      || (page.checkpoint !== null
        && (typeof page.checkpoint !== 'string' || !TRANSACTION_HASH_PATTERN.test(page.checkpoint)))
    ) {
      throw new Error('Zerion transaction discovery returned an invalid page.')
    }

    return {
      transactionHashes: page.transactionHashes,
      checkpoint: page.checkpoint,
      nextCursor,
      stale: response.headers.get('X-ArcSplit-Data-Source') === 'stale-cache',
    }
  })
}

async function discoverMainnetTransactions(
  payer: Address,
  previous: WalletScanCache | undefined,
): Promise<{ transactionHashes: Hash[]; checkpoint?: Hash; syncWarning?: string }> {
  const discovered = new Set<string>()
  const seenCursors = new Set<string>()
  let usedStalePage = false
  const priorCheckpoint = previous?.discoveryComplete
    ? previous.discoveryCheckpoint
    : undefined
  let cursor: string | undefined
  let checkpoint = priorCheckpoint
  let pageCount = 0

  while (pageCount < ZERION_MAX_PAGES_PER_SCAN) {
    const page = await fetchMainnetDiscoveryPage(payer, priorCheckpoint, cursor)
    usedStalePage ||= page.stale
    pageCount += 1
    if (pageCount === 1 && page.checkpoint) checkpoint = page.checkpoint as Hash
    for (const hash of page.transactionHashes) discovered.add(hash.toLowerCase())

    if (!page.nextCursor) break
    if (seenCursors.has(page.nextCursor)) {
      logCursorValidationFailure('pagination-repeat', page.nextCursor)
      throw new Error('Zerion transaction discovery repeated a page cursor.')
    }
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }

  if (cursor && pageCount >= ZERION_MAX_PAGES_PER_SCAN) {
    throw new Error('Zerion transaction history exceeds the supported pagination limit.')
  }
  return {
    transactionHashes: [...discovered] as Hash[],
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(usedStalePage
      ? { syncWarning: 'Zerion is temporarily rate limited. Showing cached discovery data.' }
      : {}),
  }
}

function isWalletDistributionLog(log: ReceiptLog, contractAddress: Address): boolean {
  return normalizedAddress(log.address) === normalizedAddress(contractAddress)
    && log.topics[0]?.toLowerCase() === distributedTopic.toLowerCase()
}

async function verifyMainnetTransaction(
  client: PublicClient,
  hash: Hash,
  options: OnchainScanOptions,
  receiptRequests: ReceiptRequestCache,
  blockRequests: BlockRequestCache,
): Promise<OnchainDistributionRecord[]> {
  const rawReceipt = await cachedReceiptRequest(
    receiptRequests,
    client,
    hash,
    options.contractAddress,
  )
  const receipt = receiptForVerification(rawReceipt)
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
    throw new Error(`The receipt returned for ${hash} belonged to a different transaction.`)
  }
  if (receipt.status !== 'success') return []
  if (!receipt.from) throw new Error(`The receipt for ${hash} is missing its sender.`)
  if (
    receipt.from.toLowerCase() !== options.payer.toLowerCase()
    || !receipt.to
    || receipt.to.toLowerCase() !== options.contractAddress.toLowerCase()
  ) return []

  const block = await cachedBlockRequest(
    blockRequests,
    client,
    receipt.blockNumber,
    options.contractAddress,
    'Reading an Arc transaction block',
  )
  if (block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    throw new Error(`The receipt for ${hash} did not match its canonical Arc block.`)
  }

  const records: OnchainDistributionRecord[] = []
  for (const log of receipt.logs) {
    if (!isWalletDistributionLog(log, options.contractAddress)) continue
    const [signature, ...indexedTopics] = log.topics
    if (!signature) throw new Error(`The receipt for ${hash} contains an invalid Distributed event.`)
    const eventLog: EventLog = {
      address: log.address,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      logIndex: log.logIndex,
      transactionHash: receipt.transactionHash,
      data: log.data,
      topics: [signature, ...indexedTopics],
    }
    const distributed = decodeEventLog({
      abi: [distributedEvent],
      data: eventLog.data,
      topics: eventLog.topics,
      strict: true,
    })
    if (normalizedAddress(distributed.args.payer) !== normalizedAddress(options.payer)) continue
    records.push(verifyDistributionReceipt(
      eventLog,
      receipt,
      block,
      options.payer,
      options,
    ))
  }
  return records
}

async function performMainnetDiscoveryScan(
  client: PublicClient,
  options: OnchainScanOptions,
): Promise<OnchainScanResult> {
  const { contractAddress, payer, forceRescan, onProgress } = options
  if (
    normalizedAddress(contractAddress)
    !== normalizedAddress(ARCSPLIT_MAINNET_ANALYTICS_ADDRESS)
  ) {
    throw new Error('Mainnet Analytics is configured for an unsupported ArcSplit contract.')
  }

  const key = cacheKey(options)
  const memoryCache = forceRescan ? undefined : scanCaches.get(key)
  const cacheRead = readOnchainScanCache(options)
  const persistedSnapshot = forceRescan ? undefined : cacheRead.snapshot
  const receiptRetryStates = forceRescan
    ? new Map<string, ReceiptRetryState>()
    : new Map(memoryCache?.receiptRetryStates ?? cacheRead.receiptRetryStates ?? [])
  const previous = memoryCache ?? (persistedSnapshot
    ? {
      deploymentBlock: persistedSnapshot.coverage.deploymentBlock,
      ...(persistedSnapshot.coverage.deploymentTimestamp === undefined
        ? {}
        : { deploymentTimestamp: persistedSnapshot.coverage.deploymentTimestamp }),
      scannedThroughBlock: persistedSnapshot.coverage.scannedThroughBlock,
      ...(persistedSnapshot.coverage.scannedThroughHash === undefined
        ? {}
        : { scannedThroughHash: persistedSnapshot.coverage.scannedThroughHash }),
      ...(persistedSnapshot.discoveryCheckpoint === undefined
        ? {}
        : { discoveryCheckpoint: persistedSnapshot.discoveryCheckpoint }),
      discoveryComplete: persistedSnapshot.discoveryComplete === true,
      ...(persistedSnapshot.verifiedTransactionHashes === undefined
        ? {}
        : { verifiedTransactionHashes: persistedSnapshot.verifiedTransactionHashes }),
      ...(persistedSnapshot.lastSyncedAt === undefined
        ? {}
        : { lastSyncedAt: persistedSnapshot.lastSyncedAt }),
      adaptiveBlockRange: persistedSnapshot.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE,
      records: persistedSnapshot.records,
      pendingRecords: [],
      pendingReceipts: persistedSnapshot.pendingReceipts ?? [],
      receiptRetryStates,
    }
    : undefined)
  let verifiedRecords = memoryCache?.records ?? []
  let pendingRecords = memoryCache?.pendingRecords ?? []
  let pendingReceipts = previous?.pendingReceipts ?? []
  const unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']> = []

  onProgress?.({
    phase: previous ? 'revalidating' : 'discovering',
    blocksScanned: 0n,
    totalBlocks: 0n,
    receiptsChecked: 0,
    totalReceipts: 0,
  })

  if (previous && !memoryCache) {
    const alreadyVerified = previous.records.filter(
      (record) => record.verificationStatus === 'receipt-verified',
    )
    const recordsToRevalidate = previous.records.filter(
      (record) => record.verificationStatus !== 'receipt-verified',
    )
    const revalidated = await revalidateCachedRecords(
      client,
      recordsToRevalidate,
      options,
      receiptRetryStates,
      onProgress,
    )
    verifiedRecords = [...alreadyVerified, ...revalidated.records]
    pendingRecords = revalidated.pendingRecords
    unverifiedReceipts.push(...revalidated.unverifiedReceipts)
  }

  if (previous && pendingReceipts.length > 0) {
    const retried = await revalidatePendingReceipts(
      client,
      pendingReceipts,
      options,
      receiptRetryStates,
      onProgress,
    )
    verifiedRecords = [...verifiedRecords, ...retried.records]
    pendingReceipts = retried.pendingReceipts
    unverifiedReceipts.push(...retried.unverifiedReceipts)
  }

  const recordsById = new Map(verifiedRecords.map((record) => [record.id, record]))
  const knownTransactionHashes = new Set([
    ...verifiedRecords.map((record) => record.txHash.toLowerCase()),
    ...(previous?.verifiedTransactionHashes ?? []).map((hash) => hash.toLowerCase()),
  ])
  let discovery: Awaited<ReturnType<typeof discoverMainnetTransactions>>
  try {
    discovery = await discoverMainnetTransactions(payer, previous)
  } catch (error) {
    if (!(error instanceof ZerionRateLimitError) || previous?.discoveryComplete !== true) {
      throw error
    }

    const records = [...recordsById.values()]
    const fallback: OnchainScanResult = {
      records,
      discoveryComplete: true,
      ...(previous.discoveryCheckpoint === undefined
        ? {}
        : { discoveryCheckpoint: previous.discoveryCheckpoint }),
      ...(previous.verifiedTransactionHashes === undefined
        ? {}
        : { verifiedTransactionHashes: previous.verifiedTransactionHashes }),
      ...(previous.lastSyncedAt === undefined ? {} : { lastSyncedAt: previous.lastSyncedAt }),
      ...(unverifiedReceipts.length === 0 ? {} : { unverifiedReceipts }),
      ...(pendingReceipts.length === 0 ? {} : { pendingReceipts }),
      adaptiveBlockRange: previous.adaptiveBlockRange,
      syncWarning: 'Zerion is temporarily rate limited. Showing previously verified activity.',
      coverage: {
        deploymentBlock: previous.deploymentBlock,
        ...(previous.deploymentTimestamp === undefined
          ? {}
          : { deploymentTimestamp: previous.deploymentTimestamp }),
        scannedThroughBlock: previous.scannedThroughBlock,
        ...(previous.scannedThroughHash === undefined
          ? {}
          : { scannedThroughHash: previous.scannedThroughHash }),
      },
    }
    const persistWarning = persistOnchainScanCache(options, {
      ...fallback,
      records: [...records, ...pendingRecords],
    }, receiptRetryStates)
    scanCaches.set(key, {
      ...previous,
      records,
      pendingRecords,
      pendingReceipts,
      receiptRetryStates: new Map(receiptRetryStates),
    })
    return persistWarning ? { ...fallback, cacheWarning: persistWarning } : fallback
  }
  const candidateHashes = discovery.transactionHashes.filter((hash) =>
    !knownTransactionHashes.has(hash.toLowerCase()),
  )
  const verifiedTransactionHashes = new Map(
    (previous?.verifiedTransactionHashes ?? []).map((hash) => [hash.toLowerCase(), hash]),
  )
  const receiptRequests: ReceiptRequestCache = new Map()
  const blockRequests: BlockRequestCache = new Map()
  let receiptsChecked = 0

  onProgress?.({
    phase: 'verifying',
    blocksScanned: 0n,
    totalBlocks: 0n,
    receiptsChecked,
    totalReceipts: candidateHashes.length,
  })
  for (const hash of candidateHashes) {
    const records = await verifyMainnetTransaction(
      client,
      hash,
      options,
      receiptRequests,
      blockRequests,
    )
    for (const record of records) recordsById.set(record.id, record)
    verifiedTransactionHashes.set(hash.toLowerCase(), hash)
    receiptsChecked += 1
    const checkpointRecords = [...recordsById.values()]
    const checkpointRecordsToPersist = [...checkpointRecords, ...pendingRecords]
    const highestCheckpointRecord = checkpointRecordsToPersist.reduce<OnchainDistributionRecord | undefined>(
      (highest, record) => !highest || record.blockNumber > highest.blockNumber ? record : highest,
      undefined,
    )
    const deploymentBlock = previous?.deploymentBlock ?? 0n
    const scannedThroughBlock = highestCheckpointRecord
      && highestCheckpointRecord.blockNumber > deploymentBlock
      ? highestCheckpointRecord.blockNumber
      : deploymentBlock
    const checkpointSnapshot: OnchainScanResult = {
      records: checkpointRecordsToPersist,
      discoveryComplete: true,
      ...(previous?.discoveryCheckpoint === undefined
        ? {}
        : { discoveryCheckpoint: previous.discoveryCheckpoint }),
      verifiedTransactionHashes: [...verifiedTransactionHashes.values()],
      ...(previous?.lastSyncedAt === undefined ? {} : { lastSyncedAt: previous.lastSyncedAt }),
      adaptiveBlockRange: previous?.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE,
      coverage: {
        deploymentBlock,
        scannedThroughBlock,
        ...(highestCheckpointRecord?.blockNumber === scannedThroughBlock
          ? { scannedThroughHash: highestCheckpointRecord.blockHash }
          : previous?.scannedThroughHash === undefined
            ? {}
            : { scannedThroughHash: previous.scannedThroughHash }),
      },
    }
    persistOnchainScanCache(options, checkpointSnapshot, receiptRetryStates)
    onProgress?.({
      phase: 'verifying',
      blocksScanned: 0n,
      totalBlocks: 0n,
      receiptsChecked,
      totalReceipts: candidateHashes.length,
    })
  }

  const records = [...recordsById.values()].sort((first, second) =>
    first.blockNumber < second.blockNumber
      ? -1
      : first.blockNumber > second.blockNumber
        ? 1
        : first.logIndex - second.logIndex,
  )
  const cachedRecords = [...records, ...pendingRecords]
  const highestCachedRecord = cachedRecords.reduce<OnchainDistributionRecord | undefined>(
    (highest, record) => !highest || record.blockNumber > highest.blockNumber ? record : highest,
    undefined,
  )
  const deploymentBlock = previous?.deploymentBlock ?? 0n
  const scannedThroughBlock = highestCachedRecord
    && highestCachedRecord.blockNumber > deploymentBlock
    ? highestCachedRecord.blockNumber
    : deploymentBlock
  const snapshot: OnchainScanResult = {
    records,
    discoveryComplete: true,
    ...(discovery.checkpoint === undefined ? {} : { discoveryCheckpoint: discovery.checkpoint }),
    verifiedTransactionHashes: [...verifiedTransactionHashes.values()],
    lastSyncedAt: Date.now(),
    ...(discovery.syncWarning === undefined ? {} : { syncWarning: discovery.syncWarning }),
    ...(unverifiedReceipts.length === 0 ? {} : { unverifiedReceipts }),
    ...(pendingReceipts.length === 0 ? {} : { pendingReceipts }),
    adaptiveBlockRange: previous?.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE,
    coverage: {
      deploymentBlock,
      scannedThroughBlock,
      ...(highestCachedRecord && highestCachedRecord.blockNumber === scannedThroughBlock
        ? { scannedThroughHash: highestCachedRecord.blockHash }
        : {}),
    },
  }

  const cacheSnapshot: OnchainScanResult = {
    ...snapshot,
    records: cachedRecords,
  }
  const persistWarning = persistOnchainScanCache(options, cacheSnapshot, receiptRetryStates)
  scanCaches.set(key, {
    deploymentBlock,
    scannedThroughBlock,
    ...(snapshot.coverage.scannedThroughHash === undefined
      ? {}
      : { scannedThroughHash: snapshot.coverage.scannedThroughHash }),
    ...(snapshot.discoveryCheckpoint === undefined
      ? {}
      : { discoveryCheckpoint: snapshot.discoveryCheckpoint }),
    discoveryComplete: true,
    verifiedTransactionHashes: snapshot.verifiedTransactionHashes,
    lastSyncedAt: snapshot.lastSyncedAt,
    adaptiveBlockRange: snapshot.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE,
    records,
    pendingRecords,
    pendingReceipts,
    receiptRetryStates: new Map(receiptRetryStates),
  })
  const cacheWarning = [cacheRead.warning, persistWarning].filter(Boolean).join(' ') || undefined
  return cacheWarning ? { ...snapshot, cacheWarning } : snapshot
}

async function performOnchainScan(
  client: PublicClient,
  options: OnchainScanOptions,
): Promise<OnchainScanResult> {
  const { chainId, contractAddress, networkName, payer, forceRescan, onProgress } = options
  if (!isAddress(contractAddress) || !isAddress(payer)) {
    throw new Error('A valid ArcSplit contract and payer address are required for analytics.')
  }
  if (
    chainId === ARC_MAINNET_CHAIN_ID
    && normalizedAddress(contractAddress)
      === normalizedAddress(ARCSPLIT_MAINNET_ANALYTICS_ADDRESS)
  ) {
    return performMainnetDiscoveryScan(client, options)
  }

  const logsClient = analyticsLogClient(client)
  const endpointKey = rpcEndpointKey(client, chainId)
  const key = cacheKey(options)
  const memoryCache = forceRescan ? undefined : scanCaches.get(key)
  const cacheRead = readOnchainScanCache(options)
  const persistedSnapshot = cacheRead.snapshot
  const receiptRetryStates = forceRescan
    ? new Map<string, ReceiptRetryState>()
    : new Map(memoryCache?.receiptRetryStates ?? cacheRead.receiptRetryStates ?? [])
  let previous: WalletScanCache | undefined = memoryCache
    ?? (!forceRescan && persistedSnapshot
      ? {
        deploymentBlock: persistedSnapshot.coverage.deploymentBlock,
        ...(persistedSnapshot.coverage.deploymentTimestamp === undefined
          ? {}
          : { deploymentTimestamp: persistedSnapshot.coverage.deploymentTimestamp }),
        scannedThroughBlock: persistedSnapshot.coverage.scannedThroughBlock,
        scannedThroughHash: persistedSnapshot.coverage.scannedThroughHash!,
        ...(persistedSnapshot.lastSyncedAt === undefined
          ? {}
          : { lastSyncedAt: persistedSnapshot.lastSyncedAt }),
        ...(persistedSnapshot.verifiedTransactionHashes === undefined
          ? {}
          : { verifiedTransactionHashes: persistedSnapshot.verifiedTransactionHashes }),
        adaptiveBlockRange: persistedSnapshot.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE,
        records: persistedSnapshot.records,
        pendingRecords: [],
        pendingReceipts: persistedSnapshot.pendingReceipts ?? [],
        receiptRetryStates,
      }
      : undefined)
  let deploymentBlockHint = memoryCache?.deploymentBlock
    ?? (!forceRescan ? persistedSnapshot?.coverage.deploymentBlock : undefined)
  let cacheWarning = cacheRead.warning
  let pendingRecords = memoryCache?.pendingRecords ?? []
  let pendingReceipts = previous?.pendingReceipts ?? []
  const unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']> = []

  onProgress?.({
    phase: deploymentBlockHint === undefined ? 'discovering' : 'scanning',
    blocksScanned: 0n,
    totalBlocks: 0n,
    receiptsChecked: 0,
    totalReceipts: 0,
  })

  const latestBlock = await requestWithRetry('Reading the latest Arc block number', () =>
    client.getBlockNumber(),
  { method: 'eth_blockNumber', contractAddress })
  const latest = await requestWithRetry('Reading the latest Arc block', () =>
    client.getBlock({ blockNumber: latestBlock }),
  { method: 'eth_getBlockByNumber', contractAddress, blockNumber: latestBlock })
  if (deploymentBlockHint !== undefined) {
    if (deploymentBlockHint > latestBlock
      || !await validateDeploymentBlockHint(client, contractAddress, deploymentBlockHint)) {
      deploymentBlockHint = undefined
      previous = undefined
      pendingRecords = []
      pendingReceipts = []
      cacheWarning = [
        cacheWarning,
        'The saved deployment block did not match the Arc chain; a full rescan was performed.',
      ].filter(Boolean).join(' ')
    }
  }
  const deploymentBlock = deploymentBlockHint
    ?? await findDeploymentBlock(client, chainId, contractAddress, latestBlock)
  if (previous) {
    onProgress?.({
      phase: 'confirming',
      blocksScanned: 0n,
      totalBlocks: 0n,
      receiptsChecked: 0,
      totalReceipts: 0,
    })
    let checkpointHash: Hash | undefined
    if (previous.scannedThroughBlock <= latestBlock) {
      try {
        const checkpointBlock = previous.scannedThroughBlock
        checkpointHash = previous.scannedThroughBlock === latestBlock
          ? latest.hash
          : (await requestWithRetry('Validating the cached Arc block', () =>
            client.getBlock({ blockNumber: checkpointBlock }),
          { method: 'eth_getBlockByNumber', contractAddress, blockNumber: checkpointBlock })).hash
      } catch (error) {
        if (error instanceof RpcRateLimitError) throw error
        throw new Error(
          `Could not validate cached analytics checkpoint block ${previous.scannedThroughBlock}. ${errorText(error)}`,
        )
      }
    }
    if (
      !previous.scannedThroughHash
      || checkpointHash?.toLowerCase() !== previous.scannedThroughHash.toLowerCase()
    ) {
      previous = undefined
      pendingRecords = []
      pendingReceipts = []
      cacheWarning = [
        cacheWarning,
        'The saved checkpoint did not match the canonical Arc chain; a full rescan was performed.',
      ].filter(Boolean).join(' ')
    }
  }

  if (previous) {
    if (previous.deploymentBlock !== deploymentBlock) {
      previous = undefined
      pendingRecords = []
      pendingReceipts = []
      cacheWarning = [
        cacheWarning,
        'The saved deployment block did not match the Arc chain; a full rescan was performed.',
      ].filter(Boolean).join(' ')
    } else {
      try {
        const recordsToRevalidate = memoryCache
          ? pendingRecords
          : previous.records.filter((record) => record.verificationStatus !== 'receipt-verified')
        const dueReceiptCount = new Set(recordsToRevalidate
          .filter((record) => receiptRetryIsDue(receiptRetryStates, record.txHash))
          .map((record) => record.txHash.toLowerCase())).size
        const verificationStartedAt = performance.now()
        const revalidated = await revalidateCachedRecords(
          client,
          recordsToRevalidate,
          options,
          receiptRetryStates,
          onProgress,
        )
        logAnalyticsTiming('cached_receipt_verification', verificationStartedAt, {
          receiptCount: dueReceiptCount,
          expectedBatchCount: Math.ceil(dueReceiptCount / RECEIPT_CONCURRENCY),
        })
        if (revalidated.modified && !memoryCache) {
          previous = undefined
          pendingRecords = []
          pendingReceipts = []
          cacheWarning = [
            cacheWarning,
            'A saved distribution record did not match its original event and receipt; a full rescan was performed.',
          ].filter(Boolean).join(' ')
        } else {
          previous = {
            ...previous,
            records: memoryCache
              ? [...previous.records, ...revalidated.records]
              : [
                ...previous.records.filter((record) => record.verificationStatus === 'receipt-verified'),
                ...revalidated.records,
              ],
            pendingRecords: revalidated.pendingRecords,
          }
          pendingRecords = revalidated.pendingRecords
          unverifiedReceipts.push(...revalidated.unverifiedReceipts)
        }
      } catch (error) {
        if (!(error instanceof CachedRecordVerificationError)) throw error
        previous = undefined
        pendingRecords = []
        pendingReceipts = []
        cacheWarning = [
          cacheWarning,
          `${error.message} A full rescan was performed.`,
        ].filter(Boolean).join(' ')
      }
    }
  }
  if (previous && pendingReceipts.length > 0) {
    const retried = await revalidatePendingReceipts(
      client,
      pendingReceipts,
      options,
      receiptRetryStates,
      onProgress,
    )
    previous = {
      ...previous,
      records: [...previous.records, ...retried.records],
      pendingReceipts: retried.pendingReceipts,
    }
    pendingReceipts = retried.pendingReceipts
    unverifiedReceipts.push(...retried.unverifiedReceipts)
  }

  const deploymentBlockData = deploymentBlock === latestBlock
    ? latest
    : await requestWithRetry('Reading the ArcSplit deployment block timestamp', () =>
      client.getBlock({ blockNumber: deploymentBlock }),
    { method: 'eth_getBlockByNumber', contractAddress, blockNumber: deploymentBlock })
  const deploymentTimestamp = Number(deploymentBlockData.timestamp) * 1_000
  if (!Number.isSafeInteger(deploymentTimestamp) || deploymentTimestamp <= 0) {
    throw new Error('The ArcSplit deployment block has an invalid timestamp.')
  }

  const scanFromBlock = previous ? previous.scannedThroughBlock + 1n : deploymentBlock
  const totalBlocks = latestBlock >= scanFromBlock ? latestBlock - scanFromBlock + 1n : 0n
  let blocksScanned = 0n
  let receiptsChecked = 0
  let adaptiveBlockRange = previous?.adaptiveBlockRange ?? INITIAL_LOG_BLOCK_RANGE
  if (adaptiveBlockRange > MAX_LOG_BLOCK_RANGE) adaptiveBlockRange = MAX_LOG_BLOCK_RANGE
  if (adaptiveBlockRange < 1n) adaptiveBlockRange = INITIAL_LOG_BLOCK_RANGE
  const recordsById = new Map<string, OnchainDistributionRecord>(
    (previous?.records ?? []).map((record) => [record.id, record]),
  )
  onProgress?.({
    phase: 'scanning',
    fromBlock: scanFromBlock,
    toBlock: latestBlock,
    blocksScanned,
    totalBlocks,
    receiptsChecked: 0,
    totalReceipts: 0,
  })

  const queryRange = async (
    fromBlock: bigint,
    toBlock: bigint,
    onRangeComplete: (range: { fromBlock: bigint; toBlock: bigint; logs: EventLog[] }) => Promise<void>,
  ): Promise<void> => {
    if (toBlock - fromBlock + 1n > MAX_LOG_BLOCK_RANGE) {
      let segmentStart = fromBlock
      while (segmentStart <= toBlock) {
        const segmentEnd = segmentStart + MAX_LOG_BLOCK_RANGE - 1n < toBlock
          ? segmentStart + MAX_LOG_BLOCK_RANGE - 1n
          : toBlock
        await queryRange(segmentStart, segmentEnd, onRangeComplete)
        segmentStart = segmentEnd + 1n
      }
      return
    }

    let logs: EventLog[]
    try {
      logs = await requestWithRetry('Reading ArcSplit distribution logs', () =>
        logsClient.getLogs({
          address: contractAddress,
          event: distributedEvent,
          args: { payer },
          fromBlock,
          toBlock,
        }), { method: 'eth_getLogs', contractAddress, endpointKey, fromBlock, toBlock })
    } catch (error) {
      if (error instanceof RpcRateLimitError) {
        throw new RpcRateLimitError(
          error.message,
          error.retryAt,
        )
      }
      if (isRangeLimitError(error) && fromBlock < toBlock) {
        const failedRange = toBlock - fromBlock + 1n
        adaptiveBlockRange = failedRange / 2n > 0n ? failedRange / 2n : 1n
        adaptiveBlockRange = adaptiveBlockRange > MAX_LOG_BLOCK_RANGE
          ? MAX_LOG_BLOCK_RANGE
          : adaptiveBlockRange
        const middle = (fromBlock + toBlock) / 2n
        await queryRange(fromBlock, middle, onRangeComplete)
        await queryRange(middle + 1n, toBlock, onRangeComplete)
        return
      }
      throw new Error(
        `Could not scan ArcSplit event logs for blocks ${fromBlock}–${toBlock}. The Arc RPC could not complete this request.`,
      )
    }
    await onRangeComplete({ fromBlock, toBlock, logs: logs.filter((log) => !log.removed) })
  }

  const verifyLogs = async (
    logsForRange: EventLog[],
  ): Promise<{
    records: OnchainDistributionRecord[]
    pendingReceipts: PendingReceiptEvent[]
    unverifiedReceipts: NonNullable<OnchainScanResult['unverifiedReceipts']>
  }> => {
    const uniqueLogs = new Map<string, EventLog>()
    for (const log of logsForRange) {
      if (!log.transactionHash || log.blockNumber === null) {
        throw new Error('An ArcSplit Distributed event is missing its transaction or block reference.')
      }
      if (log.logIndex === null || log.blockHash === null) {
        throw new Error('An ArcSplit Distributed event is missing its log reference.')
      }
      const eventId = `${chainId}:${normalizedAddress(contractAddress)}:${log.transactionHash.toLowerCase()}:${log.logIndex}`
      uniqueLogs.set(eventId, log)
    }

    const logs = [...uniqueLogs.values()].sort((first, second) =>
      first.blockNumber! < second.blockNumber!
        ? -1
        : first.blockNumber! > second.blockNumber!
          ? 1
          : first.logIndex! - second.logIndex!,
    )
    const blocks: BlockRequestCache = new Map()
    blocks.set(latestBlock, Promise.resolve({ timestamp: latest.timestamp, hash: latest.hash }))
    const receipts: ReceiptRequestCache = new Map()
    onProgress?.({
      phase: 'verifying',
      fromBlock: scanFromBlock,
      toBlock: latestBlock,
      blocksScanned,
      totalBlocks,
      receiptsChecked,
      totalReceipts: receiptsChecked + logs.length,
    })

    let completedReceipts = 0
    const results = await mapInBatches(
      logs,
      RECEIPT_CONCURRENCY,
      async (log) => {
        const hash = log.transactionHash
        const blockNumber = log.blockNumber
        if (!hash || blockNumber === null) {
          throw new Error('An ArcSplit event is missing its transaction or block reference.')
        }
        let rawReceipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>
        try {
          rawReceipt = await cachedReceiptRequest(receipts, client, hash, contractAddress)
        } catch (error) {
          if (!(error instanceof ReceiptLookupUnavailableError)) throw error
          recordReceiptLookupFailure(receiptRetryStates, hash)
          return {
            kind: 'pending' as const,
            event: toPendingReceiptEvent(log),
            message: redactTelemetryText(error.message),
          }
        }
        receiptRetryStates.delete(hash.toLowerCase())
        const receipt = receiptForVerification(rawReceipt)
        const block = await cachedBlockRequest(
          blocks,
          client,
          blockNumber,
          contractAddress,
          'Reading an Arc transaction block',
        )
        return {
          kind: 'verified' as const,
          record: verifyDistributionReceipt(
          log,
          receipt,
          block,
          payer,
          { chainId, networkName, contractAddress },
          ),
        }
      },
      () => {},
      (completed) => {
        completedReceipts = completed
        onProgress?.({
          phase: 'verifying',
          fromBlock: scanFromBlock,
          toBlock: latestBlock,
          blocksScanned,
          totalBlocks,
          receiptsChecked: receiptsChecked + completedReceipts,
          totalReceipts: receiptsChecked + logs.length,
        })
      },
      async (batch) => {
        await cachedReceiptBatchRequest(
          receipts,
          client,
          batch.map((log) => log.transactionHash).filter((hash): hash is Hash => hash !== null),
          contractAddress,
          chainId,
        )
      },
    )
    receiptsChecked += completedReceipts
    const records: OnchainDistributionRecord[] = []
    const pending: PendingReceiptEvent[] = []
    const issues: NonNullable<OnchainScanResult['unverifiedReceipts']> = []
    for (const result of results) {
      if (result.kind === 'verified') {
        records.push(result.record)
      } else {
        pending.push(result.event)
        issues.push({
          txHash: result.event.transactionHash,
          blockNumber: result.event.blockNumber,
          message: result.message,
        })
      }
    }
    return { records, pendingReceipts: pending, unverifiedReceipts: issues }
  }

  const persistCheckpoint = (
    checkpointBlock: bigint,
    checkpointHash: Hash,
  ): void => {
    const lastSyncedAt = checkpointBlock === latestBlock
      ? Date.now()
      : previous?.lastSyncedAt
    const records = [...recordsById.values()].sort((first, second) =>
      first.blockNumber < second.blockNumber
        ? -1
        : first.blockNumber > second.blockNumber
          ? 1
          : first.logIndex - second.logIndex,
    )
    const persistedRecords = [...records, ...pendingRecords].sort((first, second) =>
      first.blockNumber < second.blockNumber
        ? -1
        : first.blockNumber > second.blockNumber
          ? 1
          : first.logIndex - second.logIndex,
    )
    const snapshot: OnchainScanResult = {
      records: persistedRecords,
      ...(pendingReceipts.length === 0 ? {} : { pendingReceipts }),
      adaptiveBlockRange,
      ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
      coverage: {
        deploymentBlock,
        deploymentTimestamp,
        scannedThroughBlock: checkpointBlock,
        scannedThroughHash: checkpointHash,
      },
    }
    const persistWarning = persistOnchainScanCache(options, snapshot, receiptRetryStates)
    cacheWarning = [cacheWarning, persistWarning].filter(Boolean).join(' ') || undefined
    scanCaches.set(key, {
      deploymentBlock,
      deploymentTimestamp,
      scannedThroughBlock: checkpointBlock,
      scannedThroughHash: checkpointHash,
      adaptiveBlockRange,
      ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
      records,
      pendingRecords,
      pendingReceipts,
      receiptRetryStates: new Map(receiptRetryStates),
    })
  }

  const blockSyncStartedAt = performance.now()
  if (scanFromBlock <= latestBlock) {
    let fromBlock = scanFromBlock
    while (fromBlock <= latestBlock) {
      const toBlock = fromBlock + adaptiveBlockRange - 1n < latestBlock
        ? fromBlock + adaptiveBlockRange - 1n
        : latestBlock
      onProgress?.({
        phase: 'scanning',
        fromBlock: scanFromBlock,
        toBlock: latestBlock,
        blocksScanned,
        totalBlocks,
        receiptsChecked: 0,
        totalReceipts: 0,
      })
      await queryRange(fromBlock, toBlock, async (completedRange) => {
        blocksScanned += completedRange.toBlock - completedRange.fromBlock + 1n
        onProgress?.({
          phase: 'scanning',
          fromBlock: scanFromBlock,
          toBlock: latestBlock,
          blocksScanned,
          totalBlocks,
          receiptsChecked: 0,
          totalReceipts: 0,
        })
        const verified = await verifyLogs(completedRange.logs)
        for (const record of verified.records) recordsById.set(record.id, record)
        const pendingByKey = new Map(
          pendingReceipts.map((event) => [pendingReceiptKey(event), event]),
        )
        for (const event of verified.pendingReceipts) pendingByKey.set(pendingReceiptKey(event), event)
        pendingReceipts = [...pendingByKey.values()]
        unverifiedReceipts.push(...verified.unverifiedReceipts)
        if (completedRange.toBlock !== latestBlock) {
          onProgress?.({
            phase: 'confirming',
            fromBlock: scanFromBlock,
            toBlock: latestBlock,
            blocksScanned,
            totalBlocks,
            receiptsChecked,
            totalReceipts: receiptsChecked,
          })
        }
        const checkpoint = completedRange.toBlock === latestBlock
          ? latest
          : await requestWithRetry('Confirming the ArcSplit scan checkpoint', () =>
            client.getBlock({ blockNumber: completedRange.toBlock }),
          {
            method: 'eth_getBlockByNumber',
            contractAddress,
            blockNumber: completedRange.toBlock,
          })
        persistCheckpoint(completedRange.toBlock, checkpoint.hash)
      })
      fromBlock = toBlock + 1n
    }
  }

  logAnalyticsTiming('new_block_sync', blockSyncStartedAt, {
    blocksScanned: Number(blocksScanned),
    receiptCount: receiptsChecked,
  })
  onProgress?.({
    phase: 'confirming',
    fromBlock: scanFromBlock,
    toBlock: latestBlock,
    blocksScanned,
    totalBlocks,
    receiptsChecked,
    totalReceipts: receiptsChecked,
  })
  const confirmedLatest = await requestWithRetry('Rechecking the latest Arc block', () =>
    client.getBlock({ blockNumber: latestBlock }),
  { method: 'eth_getBlockByNumber', contractAddress, blockNumber: latestBlock })
  if (confirmedLatest.hash.toLowerCase() !== latest.hash.toLowerCase()) {
    throw new Error('The Arc chain head changed during analytics; retry the scan.')
  }

  persistCheckpoint(latestBlock, latest.hash)
  const snapshot: OnchainScanResult = {
    records: [...recordsById.values()].sort((first, second) =>
      first.blockNumber < second.blockNumber
        ? -1
        : first.blockNumber > second.blockNumber
          ? 1
          : first.logIndex - second.logIndex,
    ),
    ...(unverifiedReceipts.length === 0 ? {} : { unverifiedReceipts }),
    ...(pendingReceipts.length === 0 ? {} : { pendingReceipts }),
    adaptiveBlockRange,
    lastSyncedAt: scanCaches.get(key)?.lastSyncedAt ?? Date.now(),
    coverage: {
      deploymentBlock,
      deploymentTimestamp,
      scannedThroughBlock: latestBlock,
      scannedThroughHash: latest.hash,
    },
  }
  return cacheWarning ? { ...snapshot, cacheWarning } : snapshot
}

export function scanOnchainDistributions(
  client: PublicClient,
  options: OnchainScanOptions,
): Promise<OnchainScanResult> {
  const key = cacheKey(options)
  const existing = scanJobs.get(key)
  if (existing) {
    if (options.forceRescan && !existing.forceRescan) {
      return existing.promise
        .catch(() => undefined)
        .then(() => scanOnchainDistributions(client, options))
    }
    if (options.onProgress) existing.listeners.add(options.onProgress)
    return existing.promise
  }

  const rateLimitCooldown = rateLimitedScanCooldowns.get(key)
  if (rateLimitCooldown) {
    if (rateLimitCooldown.retryAt > Date.now()) {
      return Promise.reject(
        new RpcRateLimitError(rateLimitCooldown.message, rateLimitCooldown.retryAt),
      )
    }
    rateLimitedScanCooldowns.delete(key)
  }

  const listeners = new Set<(progress: OnchainScanProgress) => void>()
  if (options.onProgress) listeners.add(options.onProgress)
  const scanStartedAt = performance.now()
  let promise: Promise<OnchainScanResult>
  promise = withAnalyticsScanLimit(
    rpcEndpointKey(client, options.chainId),
    () => performOnchainScan(client, {
      ...options,
      onProgress: (progress) => {
        for (const listener of listeners) listener(progress)
      },
    }),
  ).then((result) => {
    logAnalyticsTiming('contract_sync_complete', scanStartedAt, {
      verifiedReceiptCount: result.records.length,
      unverifiedReceiptCount: result.unverifiedReceipts?.length ?? 0,
    })
    rateLimitedScanCooldowns.delete(key)
    return result
  }).catch((error: unknown) => {
    logAnalyticsTiming('contract_sync_failed', scanStartedAt, { failed: true })
    if (error instanceof RpcRateLimitError) {
      const retryAt = Math.max(
        error.retryAt,
        Date.now() + RPC_RATE_LIMIT_SCAN_COOLDOWN_MS,
      )
      rateLimitedScanCooldowns.set(key, { retryAt, message: error.message })
      throw new RpcRateLimitError(error.message, retryAt)
    }
    throw error
  }).finally(() => {
    if (scanJobs.get(key)?.promise === promise) scanJobs.delete(key)
  })
  scanJobs.set(key, { promise, listeners, forceRescan: options.forceRescan === true })
  return promise
}

export interface LocalOnlyDistribution {
  id: string
  txHash: Hash
  chainId: number
  networkName: string
  contractAddress?: Address
  status: SplitHistoryEntry['status']
  totalRaw: string
  recipients: SplitHistoryEntry['recipients']
  createdAt: number
  source: 'local'
}

export interface MergedDistribution {
  txHash: Hash
  chainId: number
  networkName: string
  totalRaw: string
  recipients: Array<{ address: string; amountRaw: string }>
  createdAt: number
  source: 'on-chain' | 'local'
  status: 'success' | 'failed' | undefined
  contractAddress?: Address
  blockNumber?: bigint
  alsoSavedLocally: boolean
}

export function mergeOnchainAndLocalHistory(
  onchain: OnchainDistributionRecord[],
  local: SplitHistoryEntry[],
  networkName: string,
): { records: MergedDistribution[]; localOnly: LocalOnlyDistribution[] } {
  const localByHash = new Map(local.map((entry) => [entry.txHash.toLowerCase(), entry]))
  const onchainHashes = new Set(onchain.map((entry) => entry.txHash.toLowerCase()))
  const onchainRecords: MergedDistribution[] = onchain.map((entry) => ({
    txHash: entry.txHash,
    chainId: entry.chainId,
    networkName: entry.networkName,
    totalRaw: entry.totalRaw,
    recipients: entry.recipients,
    createdAt: entry.createdAt,
    source: 'on-chain',
    status: 'success',
    contractAddress: entry.contractAddress,
    blockNumber: entry.blockNumber,
    alsoSavedLocally: localByHash.has(entry.txHash.toLowerCase()),
  }))
  const localOnly = local
    .filter((entry) => !onchainHashes.has(entry.txHash.toLowerCase()))
    .map<LocalOnlyDistribution>((entry) => ({
      id: entry.id,
      txHash: entry.txHash,
      chainId: entry.chainId,
      networkName,
      ...(entry.contractAddress ? { contractAddress: entry.contractAddress } : {}),
      status: entry.status,
      totalRaw: entry.totalRaw,
      recipients: entry.recipients,
      createdAt: entry.createdAt,
      source: 'local',
    }))
  const localRecords: MergedDistribution[] = localOnly.map((entry) => ({
    txHash: entry.txHash,
    chainId: entry.chainId,
    networkName: entry.networkName,
    totalRaw: entry.totalRaw,
    recipients: entry.recipients,
    createdAt: entry.createdAt,
    source: 'local',
    status: entry.status,
    ...(entry.contractAddress ? { contractAddress: entry.contractAddress } : {}),
    alsoSavedLocally: true,
  }))
  return {
    records: [...onchainRecords, ...localRecords].sort((first, second) => second.createdAt - first.createdAt),
    localOnly,
  }
}
