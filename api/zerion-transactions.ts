import { Buffer } from 'node:buffer'
import { isAddress } from 'viem'
import { ARCSPLIT_MAINNET_ANALYTICS_ADDRESS } from '../src/utils/arcsplitMainnetAddress.js'

const ZERION_API_ORIGIN = 'https://api.zerion.io'
const ZERION_PAGE_SIZE = '100'
const ZERION_PAGE_CACHE_TTL_MS = 60_000
const ZERION_PAGE_STALE_TTL_MS = 15 * 60_000
const ZERION_PAGE_CACHE_MAX_ENTRIES = 256
const ZERION_SHARED_CACHE_CONTROL =
  'public, s-maxage=30, stale-while-revalidate=120, stale-if-error=300'
const HASH_PATTERN = /^0x[0-9a-f]{64}$/i
const RATE_LIMIT_HEADER_NAMES = [
  'RateLimit-Org-Second-Limit',
  'RateLimit-Org-Second-Remaining',
  'RateLimit-Org-Second-Reset',
  'RateLimit-Org-Day-Limit',
  'RateLimit-Org-Day-Remaining',
  'RateLimit-Org-Day-Reset',
  'RateLimit-Org-Month-Limit',
  'RateLimit-Org-Month-Remaining',
  'RateLimit-Org-Month-Reset',
  'RateLimit-FreeOrgIP-Limit',
  'RateLimit-FreeOrgIP-Remaining',
  'RateLimit-FreeOrgIP-Reset',
  'Retry-After',
  'RateLimit-Org-Tier',
] as const
type RateLimitHeaderName = typeof RATE_LIMIT_HEADER_NAMES[number]
type RateLimitHeaderValues = Partial<Record<RateLimitHeaderName, string>>

export interface ZerionTransactionsPage {
  transactionHashes: string[]
  checkpoint: string | null
  nextCursor: string | null
}

interface ZerionApiRequest {
  method?: string
  query?: Record<string, string | string[] | undefined>
}

interface ZerionApiResponse {
  status(code: number): ZerionApiResponse
  json(body: unknown): void
  setHeader?(name: string, value: string): void
}

type ZerionFetcher = typeof fetch

export class ZerionTransactionsApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly retryAfter?: string,
    readonly secondReset?: string,
  ) {
    super(message)
    this.name = 'ZerionTransactionsApiError'
  }
}

interface CachedZerionPage {
  page: ZerionTransactionsPage
  cachedAt: number
}

interface ZerionPageLoad {
  page: ZerionTransactionsPage
  stale: boolean
}

const zerionPageCache = new Map<string, CachedZerionPage>()
const zerionPageInFlight = new Map<string, Promise<ZerionPageLoad>>()
const fetcherCacheIds = new WeakMap<ZerionFetcher, number>()
let nextFetcherCacheId = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function queryValue(
  query: ZerionApiRequest['query'],
  key: string,
): string | undefined {
  const value = query?.[key]
  return typeof value === 'string' ? value : undefined
}

function sanitizedStatusText(
  statusText: string,
  apiKey: string,
  sensitiveValues: readonly (string | undefined)[],
): string {
  let message = statusText
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted]')
    .replace(/0x[0-9a-f]{8,}/gi, '[redacted]')

  for (const sensitiveValue of sensitiveValues) {
    const trimmedValue = sensitiveValue?.trim()
    if (trimmedValue) {
      message = message.split(trimmedValue).join('[redacted]')
    }
  }

  const trimmedApiKey = apiKey.trim()
  if (trimmedApiKey) {
    const basicAuthorization = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`
    message = message
      .split(basicAuthorization).join('[redacted]')
      .split(trimmedApiKey).join('[redacted]')
  }

  return message.replace(/\s+/g, ' ').trim().slice(0, 160) || 'No upstream status text'
}

function fetchExceptionName(error: unknown): string {
  const name = error instanceof Error ? error.name : 'UnknownError'
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'Error'
}

function sanitizedRateLimitHeaderValue(
  name: RateLimitHeaderName,
  rawValue: string,
  sensitiveValues: readonly (string | undefined)[],
): string | undefined {
  const value = rawValue.trim()
  const normalizedValue = value.toLowerCase()
  const containsSensitiveValue = sensitiveValues.some((sensitiveValue) => {
    const normalizedSensitiveValue = sensitiveValue?.trim().toLowerCase()
    return Boolean(
      normalizedSensitiveValue
      && (
        normalizedValue.includes(normalizedSensitiveValue)
        || (
          name === 'RateLimit-Org-Tier'
          && normalizedSensitiveValue.includes(normalizedValue)
        )
      ),
    )
  })
  if (
    !value
    || value.length > 64
    || containsSensitiveValue
  ) {
    return undefined
  }

  if (name === 'Retry-After') {
    if (/^\d{1,10}(?:\.\d{1,3})?$/.test(value)) return value

    const retryDate = new Date(value)
    if (
      Number.isNaN(retryDate.getTime())
      || retryDate.toUTCString() !== value
    ) {
      return undefined
    }
    return retryDate.toUTCString()
  }

  if (name === 'RateLimit-Org-Tier') {
    if (
      !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)
      || /^(?:basic|bearer|token|secret|authorization|api[-_]?key)$/i.test(value)
      || /0x[0-9a-f]{8,}/i.test(value)
    ) {
      return undefined
    }
    return value
  }

  return /^\d{1,12}(?:\.\d{1,6})?$/.test(value) ? value : undefined
}

function rateLimitHeaderValues(
  headers: Headers,
  sensitiveValues: readonly (string | undefined)[],
): RateLimitHeaderValues {
  const values: RateLimitHeaderValues = {}
  for (const name of RATE_LIMIT_HEADER_NAMES) {
    const rawValue = headers.get(name)
    if (rawValue === null) continue

    const value = sanitizedRateLimitHeaderValue(name, rawValue, sensitiveValues)
    if (value !== undefined) values[name] = value
  }
  return values
}

function logUpstreamFailure(
  responseReceived: boolean,
  statusCode: number | null,
  outcome: 'fetch-failed' | 'non-2xx',
  detail: string,
  rateLimitHeaders: RateLimitHeaderValues = {},
): void {
  console.warn('[zerion-transactions] upstream request diagnostic', {
    upstreamResponseReceived: responseReceived,
    statusCode,
    outcome,
    detail,
    ...rateLimitHeaders,
  })
}

function logCursorValidationFailure(stage: string, cursorLength: number | null): void {
  if (process.env.NODE_ENV !== 'development') return

  console.warn('[zerion-transactions] cursor validation failed', {
    stage,
    cursorLength,
  })
}

function pageUrl(
  address: string,
  cursor?: string,
  validationStage = 'request-cursor',
): string {
  const expectedPath = `/v1/wallets/${address.toLowerCase()}/transactions/`
  if (cursor !== undefined) {
    let url: URL
    try {
      url = new URL(cursor)
    } catch {
      logCursorValidationFailure(`${validationStage}-url-parse`, cursor.length)
      throw new ZerionTransactionsApiError(400, 'The Zerion page cursor is invalid.')
    }
    const pathMatch = /^\/v1\/wallets\/([^/]+)\/transactions\/?$/.exec(url.pathname)
    if (
      url.protocol !== 'https:'
      || url.origin !== ZERION_API_ORIGIN
      || pathMatch?.[1]?.toLowerCase() !== address.toLowerCase()
      || url.username
      || url.password
      || url.hash
    ) {
      logCursorValidationFailure(`${validationStage}-endpoint`, cursor.length)
      throw new ZerionTransactionsApiError(400, 'The Zerion page cursor is invalid.')
    }
    return cursor
  }

  const url = new URL(expectedPath, ZERION_API_ORIGIN)
  url.searchParams.set('filter[chain_ids]', 'arc')
  url.searchParams.set('page[size]', ZERION_PAGE_SIZE)
  return url.toString()
}

export async function fetchZerionTransactionsPage(
  address: string,
  contractAddress: string,
  checkpoint: string | undefined,
  cursor: string | undefined,
  apiKey: string | undefined,
  fetcher: ZerionFetcher = fetch,
): Promise<ZerionTransactionsPage> {
  if (
    !isAddress(address)
    || (checkpoint !== undefined && !HASH_PATTERN.test(checkpoint))
  ) {
    throw new ZerionTransactionsApiError(400, 'The wallet address or checkpoint is invalid.')
  }
  if (
    !isAddress(contractAddress)
    || contractAddress.toLowerCase() !== ARCSPLIT_MAINNET_ANALYTICS_ADDRESS.toLowerCase()
  ) {
    throw new ZerionTransactionsApiError(400, 'The ArcSplit Mainnet contract is invalid.')
  }
  if (!apiKey?.trim()) {
    if (process.env.NODE_ENV === 'development') {
      console.warn(
        '[zerion-transactions] 503 branch: missing ZERION_API_KEY; key present:',
        Boolean(apiKey?.trim()),
      )
    }
    throw new ZerionTransactionsApiError(503, 'Zerion transaction discovery is not configured.')
  }

  const url = pageUrl(address, cursor)
  let response: Response
  try {
    response = await fetcher(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`,
      },
    })
  } catch (error) {
    logUpstreamFailure(
      false,
      null,
      'fetch-failed',
      fetchExceptionName(error),
    )
    throw new ZerionTransactionsApiError(502, 'Zerion transaction discovery failed.')
  }
  if (!response.ok) {
    const rateLimitHeaders = rateLimitHeaderValues(response.headers, [
      apiKey,
      address,
      contractAddress,
      cursor,
    ])
    logUpstreamFailure(
      true,
      response.status,
      'non-2xx',
      sanitizedStatusText(response.statusText, apiKey, [
        address,
        contractAddress,
        cursor,
      ]),
      rateLimitHeaders,
    )
    throw new ZerionTransactionsApiError(
      response.status === 429 ? 429 : 502,
      'Zerion transaction discovery failed.',
      rateLimitHeaders['Retry-After'],
      rateLimitHeaders['RateLimit-Org-Second-Reset'],
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ZerionTransactionsApiError(502, 'Zerion returned an invalid transaction page.')
  }
  if (!isRecord(payload) || !Array.isArray(payload.data) || !isRecord(payload.links)) {
    throw new ZerionTransactionsApiError(502, 'Zerion returned an invalid transaction page.')
  }

  const nextValue = payload.links.next
  let nextCursor: string | null
  if (nextValue === undefined || nextValue === null) {
    nextCursor = null
  } else if (typeof nextValue !== 'string') {
    logCursorValidationFailure('links.next-type', null)
    throw new ZerionTransactionsApiError(502, 'Zerion returned an invalid page cursor.')
  } else {
    try {
      pageUrl(address, nextValue, 'links.next')
    } catch {
      throw new ZerionTransactionsApiError(502, 'Zerion returned an invalid page cursor.')
    }
    nextCursor = nextValue
  }

  let pageCheckpoint: string | null = null
  let reachedCheckpoint = false
  const transactionHashes = new Set<string>()
  for (const item of payload.data) {
    if (!isRecord(item) || !isRecord(item.attributes)) continue
    const attributes = item.attributes
    const hash = typeof attributes.hash === 'string' && HASH_PATTERN.test(attributes.hash)
      ? attributes.hash
      : undefined
    if (pageCheckpoint === null && hash) pageCheckpoint = hash
    if (hash && checkpoint && hash.toLowerCase() === checkpoint.toLowerCase()) {
      reachedCheckpoint = true
      break
    }

    if (
      hash
      && attributes.status === 'confirmed'
      && typeof attributes.sent_from === 'string'
      && attributes.sent_from.toLowerCase() === address.toLowerCase()
      && typeof attributes.sent_to === 'string'
      && attributes.sent_to.toLowerCase() === contractAddress.toLowerCase()
    ) {
      transactionHashes.add(hash.toLowerCase())
    }
  }
  if (payload.data.length > 0 && pageCheckpoint === null) {
    throw new ZerionTransactionsApiError(502, 'Zerion returned a transaction without a valid hash.')
  }

  return {
    transactionHashes: [...transactionHashes],
    checkpoint: pageCheckpoint,
    nextCursor: reachedCheckpoint ? null : nextCursor,
  }
}

function zerionPageCacheKey(
  address: string,
  contractAddress: string,
  checkpoint: string | undefined,
  cursor: string | undefined,
  fetcher: ZerionFetcher,
): string {
  let fetcherId = fetcherCacheIds.get(fetcher)
  if (fetcherId === undefined) {
    fetcherId = nextFetcherCacheId
    nextFetcherCacheId += 1
    fetcherCacheIds.set(fetcher, fetcherId)
  }
  return JSON.stringify([
    fetcherId,
    address.toLowerCase(),
    contractAddress.toLowerCase(),
    checkpoint?.toLowerCase() ?? null,
    cursor ?? null,
  ])
}

function storeZerionPage(key: string, page: ZerionTransactionsPage): void {
  zerionPageCache.delete(key)
  zerionPageCache.set(key, { page, cachedAt: Date.now() })
  while (zerionPageCache.size > ZERION_PAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = zerionPageCache.keys().next().value
    if (oldestKey === undefined) break
    zerionPageCache.delete(oldestKey)
  }
}

async function loadZerionPage(
  address: string,
  contractAddress: string,
  checkpoint: string | undefined,
  cursor: string | undefined,
  apiKey: string | undefined,
  fetcher: ZerionFetcher,
): Promise<ZerionPageLoad> {
  const key = zerionPageCacheKey(address, contractAddress, checkpoint, cursor, fetcher)
  const cached = zerionPageCache.get(key)
  const age = cached ? Date.now() - cached.cachedAt : undefined
  if (cached && age !== undefined && age <= ZERION_PAGE_CACHE_TTL_MS) {
    zerionPageCache.delete(key)
    zerionPageCache.set(key, cached)
    return { page: cached.page, stale: false }
  }

  const existing = zerionPageInFlight.get(key)
  if (existing) return existing

  const pending = (async (): Promise<ZerionPageLoad> => {
    try {
      const page = await fetchZerionTransactionsPage(
        address,
        contractAddress,
        checkpoint,
        cursor,
        apiKey,
        fetcher,
      )
      storeZerionPage(key, page)
      return { page, stale: false }
    } catch (error) {
      if (
        error instanceof ZerionTransactionsApiError
        && error.statusCode === 429
        && cached
        && age !== undefined
        && age <= ZERION_PAGE_STALE_TTL_MS
      ) {
        return { page: cached.page, stale: true }
      }
      throw error
    }
  })()
  zerionPageInFlight.set(key, pending)
  try {
    return await pending
  } finally {
    if (zerionPageInFlight.get(key) === pending) zerionPageInFlight.delete(key)
  }
}

export async function handleZerionTransactions(
  request: ZerionApiRequest,
  response: ZerionApiResponse,
  apiKey = process.env.ZERION_API_KEY,
  fetcher: ZerionFetcher = fetch,
): Promise<void> {
  if (request.method !== 'GET') {
    response.status(405).json({ error: 'Method not allowed.' })
    return
  }

  const query = request.query ?? {}
  if (query.cursor !== undefined && typeof query.cursor !== 'string') {
    logCursorValidationFailure('request-query-type', null)
  }
  const invalidQueryValue = ['address', 'contract', 'checkpoint', 'cursor'].some((key) => {
    const value = query[key]
    return value !== undefined && typeof value !== 'string'
  })
  if (invalidQueryValue) {
    response.status(400).json({ error: 'The transaction discovery query is invalid.' })
    return
  }

  const address = queryValue(request.query, 'address')
  const contractAddress = queryValue(request.query, 'contract')
  const checkpoint = queryValue(request.query, 'checkpoint')
  const cursor = queryValue(request.query, 'cursor')
  if (!address || !contractAddress) {
    response.status(400).json({ error: 'A wallet and ArcSplit contract are required.' })
    return
  }

  try {
    const { page, stale } = await loadZerionPage(
      address,
      contractAddress,
      checkpoint,
      cursor,
      apiKey,
      fetcher,
    )
    response.setHeader?.(
      'Cache-Control',
      stale ? 'no-store' : ZERION_SHARED_CACHE_CONTROL,
    )
    if (stale) response.setHeader?.('X-ArcSplit-Data-Source', 'stale-cache')
    response.status(200).json(page)
  } catch (error) {
    const statusCode = error instanceof ZerionTransactionsApiError ? error.statusCode : 502
    const message = error instanceof ZerionTransactionsApiError
      ? error.message
      : 'Zerion transaction discovery failed.'
    response.setHeader?.('Cache-Control', 'no-store')
    if (error instanceof ZerionTransactionsApiError && error.statusCode === 429) {
      if (error.retryAfter) response.setHeader?.('Retry-After', error.retryAfter)
      if (error.secondReset) {
        response.setHeader?.('RateLimit-Org-Second-Reset', error.secondReset)
      }
    }
    response.status(statusCode).json({ error: message })
  }
}

export default function handler(
  request: ZerionApiRequest,
  response: ZerionApiResponse,
): Promise<void> {
  return handleZerionTransactions(request, response)
}
