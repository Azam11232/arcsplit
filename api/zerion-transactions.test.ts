import { afterEach, describe, expect, it, vi } from 'vitest'
import { Buffer } from 'node:buffer'
import {
  fetchZerionTransactionsPage,
  handleZerionTransactions,
} from './zerion-transactions'
import type { ZerionTransactionsPage } from './zerion-transactions'
import { ARCSPLIT_MAINNET_ANALYTICS_ADDRESS } from '../src/utils/arcsplitMainnetAddress'

const wallet = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const firstHash = `0x${'1'.repeat(64)}`
const olderHash = `0x${'2'.repeat(64)}`
const apiKey = 'server-only-test-secret'

function zerionPage(
  data: unknown[],
  next: string | null,
): Record<string, unknown> {
  return {
    data,
    links: { next },
  }
}

function transaction(
  hash: string,
  sentFrom = wallet,
  sentTo: string = ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
  status = 'confirmed',
  operationType = 'transfer',
) {
  return {
    attributes: {
      hash,
      sent_from: sentFrom,
      sent_to: sentTo,
      status,
      operation_type: operationType,
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createApiResponse() {
  let statusCode = 0
  let body: unknown
  const headers: Record<string, string> = {}
  const response = {
    status(code: number) {
      statusCode = code
      return response
    },
    setHeader(name: string, value: string) {
      headers[name] = value
    },
    json(value: unknown) {
      body = value
    },
  } as Parameters<typeof handleZerionTransactions>[1]
  return {
    response,
    get statusCode() { return statusCode },
    get body() { return body },
    get headers() { return { ...headers } },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Zerion transaction discovery API', () => {
  it('preserves long Zerion cursors across consecutive pages and stops on a null cursor', async () => {
    const secondCursor = `https://api.zerion.io/v1/wallets/${wallet.toUpperCase()}/transactions?page%5Bafter%5D=page-2&page%5Bsize%5D=100&filter%5Bchain_ids%5D=arc&filter%5Btrash%5D=all&currency=USD`
    const longPageToken = 'x'.repeat(8_200)
    const thirdCursor = `https://api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=${longPageToken}&page%5Bsize%5D=50&filter%5Bchain_ids%5D=arc&filter%5Btrash%5D=only&currency=EUR`
    const fourthCursor = `https://api.zerion.io/v1/wallets/${wallet.toUpperCase()}/transactions/?page%5Bafter%5D=page-4&page%5Bsize%5D=25&filter%5Bchain_ids%5D=arc&filter%5Btrash%5D=include&currency=USD`
    const thirdHash = `0x${'3'.repeat(64)}`
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(zerionPage([transaction(firstHash)], secondCursor)))
      .mockResolvedValueOnce(jsonResponse(zerionPage([transaction(olderHash)], thirdCursor)))
      .mockResolvedValueOnce(jsonResponse(zerionPage([transaction(thirdHash)], fourthCursor)))
      .mockResolvedValueOnce(jsonResponse(zerionPage([], null)))

    const firstPage: ZerionTransactionsPage = await fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      undefined,
      apiKey,
      fetcher,
    )
    expect(firstPage).toEqual({
      transactionHashes: [firstHash],
      checkpoint: firstHash,
      nextCursor: secondCursor,
    })

    const secondPage = await fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      firstPage.nextCursor ?? undefined,
      apiKey,
      fetcher,
    )
    expect(secondPage).toEqual({
      transactionHashes: [olderHash],
      checkpoint: olderHash,
      nextCursor: thirdCursor,
    })

    const thirdPage = await fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      secondPage.nextCursor ?? undefined,
      apiKey,
      fetcher,
    )
    expect(thirdPage).toEqual({
      transactionHashes: [thirdHash],
      checkpoint: thirdHash,
      nextCursor: fourthCursor,
    })

    const fourthPage = await fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      thirdPage.nextCursor ?? undefined,
      apiKey,
      fetcher,
    )
    expect(fourthPage).toEqual({
      transactionHashes: [],
      checkpoint: null,
      nextCursor: null,
    })
    expect(fetcher).toHaveBeenCalledTimes(4)
    const firstRequest = fetcher.mock.calls[0]
    expect(new URL(String(firstRequest?.[0])).searchParams.get('filter[chain_ids]')).toBe('arc')
    expect(new URL(String(firstRequest?.[0])).searchParams.get('page[size]')).toBe('100')
    expect(String(fetcher.mock.calls[1]?.[0])).toBe(secondCursor)
    expect(String(fetcher.mock.calls[2]?.[0])).toBe(thirdCursor)
    expect(String(fetcher.mock.calls[3]?.[0])).toBe(fourthCursor)
    expect(new Headers(firstRequest?.[1]?.headers).get('Authorization'))
      .toBe(`Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`)
  })

  it('deduplicates hashes and filters sender, target, and confirmed status without using operation type', async () => {
    const fetcher: typeof fetch = vi.fn(async (_input: RequestInfo | URL) => jsonResponse(zerionPage([
      transaction(firstHash, wallet, ARCSPLIT_MAINNET_ANALYTICS_ADDRESS, 'confirmed', 'unknown'),
      transaction(firstHash),
      transaction(olderHash, '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'),
      transaction(`0x${'3'.repeat(64)}`, wallet, '0x3333333333333333333333333333333333333333'),
      transaction(`0x${'4'.repeat(64)}`, wallet, ARCSPLIT_MAINNET_ANALYTICS_ADDRESS, 'pending'),
      transaction(`0x${'5'.repeat(64)}`, wallet, ARCSPLIT_MAINNET_ANALYTICS_ADDRESS, 'failed'),
    ], null)))

    const page = await fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      undefined,
      apiKey,
      fetcher,
    )
    expect(page.transactionHashes).toEqual([firstHash])
  })

  it('rejects cursors outside the requested Zerion wallet endpoint', async () => {
    const fetcher: typeof fetch = vi.fn()
    await expect(fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      'https://attacker.example/transactions/',
      apiKey,
      fetcher,
    )).rejects.toThrow('cursor is invalid')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    `http://api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=x`,
    `https://user:password@api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=x`,
    `https://api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=x#fragment`,
    `https://api.zerion.io/v1/wallets/${wallet}/balances/`,
  ])('rejects an unsafe or unexpected Zerion cursor URL', async (cursor) => {
    const fetcher: typeof fetch = vi.fn()
    await expect(fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      cursor,
      apiKey,
      fetcher,
    )).rejects.toThrow('cursor is invalid')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('treats an omitted links.next as the end of pagination', async () => {
    const fetcher: typeof fetch = vi.fn(async () => jsonResponse({ data: [], links: {} }))

    const page = await fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      undefined,
      apiKey,
      fetcher,
    )

    expect(page.nextCursor).toBeNull()
  })

  it('logs only the failed cursor validation stage and length in development', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cursor = `https://api.zerion.io/v1/wallets/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/transactions/`
    const fetcher: typeof fetch = vi.fn()

    await expect(fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      cursor,
      apiKey,
      fetcher,
    )).rejects.toThrow('cursor is invalid')

    expect(warn).toHaveBeenCalledWith(
      '[zerion-transactions] cursor validation failed',
      {
        stage: 'request-cursor-endpoint',
        cursorLength: cursor.length,
      },
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain(cursor)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(apiKey)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('reports a non-string links.next without logging its contents', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cursor = { href: `https://api.zerion.io/v1/wallets/${wallet}/transactions/` }
    const fetcher: typeof fetch = vi.fn(async () => jsonResponse({
      data: [],
      links: { next: cursor },
    }))

    await expect(fetchZerionTransactionsPage(
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      undefined,
      undefined,
      apiKey,
      fetcher,
    )).rejects.toThrow('Zerion returned an invalid page cursor.')

    expect(warn).toHaveBeenCalledWith(
      '[zerion-transactions] cursor validation failed',
      { stage: 'links.next-type', cursorLength: null },
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain(JSON.stringify(cursor))
    expect(JSON.stringify(warn.mock.calls)).not.toContain(apiKey)
  })

  it('logs sanitized non-2xx diagnostics in production without exposing upstream details', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const transactionHash = `0x${'a'.repeat(64)}`
    const cursor = `https://api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=private-cursor-value`
    const requestUrl = cursor
    const fetcher: typeof fetch = vi.fn(async () => new Response(
      JSON.stringify({
        message: apiKey,
        transactionHash,
        marker: 'raw-upstream-body',
      }),
      {
        status: 401,
        statusText: `Unauthorized ${apiKey} ${transactionHash} ${cursor}`,
        headers: {
          'RateLimit-Org-Second-Limit': '3',
          'RateLimit-Org-Second-Remaining': '0',
          'RateLimit-Org-Second-Reset': '2',
          'RateLimit-Org-Day-Limit': '100',
          'RateLimit-Org-Day-Remaining': '17',
          'RateLimit-Org-Day-Reset': '10',
          'RateLimit-Org-Month-Limit': '1000',
          'RateLimit-Org-Month-Remaining': '99',
          'RateLimit-Org-Month-Reset': '20',
          'RateLimit-FreeOrgIP-Limit': '10',
          'RateLimit-FreeOrgIP-Remaining': '8',
          'RateLimit-FreeOrgIP-Reset': '1',
          'Retry-After': '30',
          'RateLimit-Org-Tier': 'free',
          Authorization: 'Bearer upstream-header-secret',
          'X-Api-Key': apiKey,
          'X-Unlisted-Header': 'unlisted-header-secret',
        },
      },
    ))
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        cursor,
      },
    }, result.response, apiKey, fetcher)

    expect(result.statusCode).toBe(502)
    expect(result.body).toEqual({ error: 'Zerion transaction discovery failed.' })
    expect(warn).toHaveBeenCalledWith(
      '[zerion-transactions] upstream request diagnostic',
      {
        upstreamResponseReceived: true,
        statusCode: 401,
        outcome: 'non-2xx',
        detail: 'Unauthorized [redacted] [redacted] [redacted]',
        'RateLimit-Org-Second-Limit': '3',
        'RateLimit-Org-Second-Remaining': '0',
        'RateLimit-Org-Second-Reset': '2',
        'RateLimit-Org-Day-Limit': '100',
        'RateLimit-Org-Day-Remaining': '17',
        'RateLimit-Org-Day-Reset': '10',
        'RateLimit-Org-Month-Limit': '1000',
        'RateLimit-Org-Month-Remaining': '99',
        'RateLimit-Org-Month-Reset': '20',
        'RateLimit-FreeOrgIP-Limit': '10',
        'RateLimit-FreeOrgIP-Remaining': '8',
        'RateLimit-FreeOrgIP-Reset': '1',
        'Retry-After': '30',
        'RateLimit-Org-Tier': 'free',
      },
    )
    const logged = JSON.stringify(warn.mock.calls)
    for (const sensitiveValue of [
      apiKey,
      transactionHash,
      'raw-upstream-body',
      'Authorization',
      'Bearer upstream-header-secret',
      'unlisted-header-secret',
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      cursor,
      requestUrl,
    ]) {
      expect(logged).not.toContain(sensitiveValue)
    }
  })

  it('omits unsafe values from allowlisted rate limit headers', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cursor = `https://api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=private-cursor-value`
    const retryUrl = `https://api.zerion.io/v1/wallets/${wallet}/transactions/?cursor=private-cursor-value`
    const fetcher: typeof fetch = vi.fn(async () => new Response('{}', {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'RateLimit-Org-Second-Remaining': apiKey,
        'RateLimit-Org-Day-Limit': '12',
        'RateLimit-Org-Tier': `free-${apiKey}`,
        'Retry-After': retryUrl,
        'X-Unlisted-Header': 'unlisted-header-secret',
      },
    }))
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        cursor,
      },
    }, result.response, apiKey, fetcher)

    expect(result.statusCode).toBe(429)
    expect(result.body).toEqual({ error: 'Zerion transaction discovery failed.' })
    expect(warn).toHaveBeenCalledWith(
      '[zerion-transactions] upstream request diagnostic',
      {
        upstreamResponseReceived: true,
        statusCode: 429,
        outcome: 'non-2xx',
        detail: 'Too Many Requests',
        'RateLimit-Org-Day-Limit': '12',
      },
    )
    const logged = JSON.stringify(warn.mock.calls)
    for (const sensitiveValue of [
      apiKey,
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      cursor,
      retryUrl,
      'unlisted-header-secret',
    ]) {
      expect(logged).not.toContain(sensitiveValue)
    }
  })

  it('returns a generic 429 with only safe retry timing headers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetcher: typeof fetch = vi.fn(async () => new Response('{}', {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'Retry-After': '2',
        'RateLimit-Org-Second-Reset': '1',
        'RateLimit-Org-Day-Remaining': '280',
        'RateLimit-Org-Tier': 'demo',
        'X-Unlisted-Header': 'private-upstream-value',
      },
    }))
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    }, result.response, apiKey, fetcher)

    expect(result.statusCode).toBe(429)
    expect(result.body).toEqual({ error: 'Zerion transaction discovery failed.' })
    expect(result.headers).toEqual({
      'Cache-Control': 'no-store',
      'Retry-After': '2',
      'RateLimit-Org-Second-Reset': '1',
    })
    expect(JSON.stringify(result.body)).not.toContain(apiKey)
    expect(JSON.stringify(result.headers)).not.toContain('private-upstream-value')
    expect(warn).toHaveBeenCalledOnce()
  })

  it('coalesces concurrent identical requests and caches successful pages', async () => {
    const cacheWallet = '0xabababababababababababababababababababab'
    let releaseFetch: (() => void) | undefined
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve })
    const fetcher: typeof fetch = vi.fn(async () => {
      await fetchGate
      return jsonResponse(zerionPage([transaction(firstHash, cacheWallet)], null))
    })
    const request = {
      method: 'GET',
      query: {
        address: cacheWallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    }
    const first = createApiResponse()
    const second = createApiResponse()
    const firstCall = handleZerionTransactions(request, first.response, apiKey, fetcher)
    const secondCall = handleZerionTransactions(request, second.response, apiKey, fetcher)

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    releaseFetch?.()
    await Promise.all([firstCall, secondCall])

    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.body).toEqual(second.body)
    expect(first.headers['Cache-Control']).toContain('s-maxage=30')

    const cached = createApiResponse()
    await handleZerionTransactions(request, cached.response, apiKey, fetcher)
    expect(cached.body).toEqual(first.body)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('serves a bounded stale page when Zerion rate-limits a refresh', async () => {
    vi.useFakeTimers()
    const cacheWallet = '0xacacacacacacacacacacacacacacacacacacacac'
    const fetcher: typeof fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(zerionPage([transaction(firstHash, cacheWallet)], null)))
      .mockResolvedValueOnce(new Response('{}', {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'Retry-After': '2' },
      }))
    const request = {
      method: 'GET',
      query: {
        address: cacheWallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    }
    const initial = createApiResponse()
    await handleZerionTransactions(request, initial.response, apiKey, fetcher)
    await vi.advanceTimersByTimeAsync(60_001)

    const limited = createApiResponse()
    await handleZerionTransactions(request, limited.response, apiKey, fetcher)

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(limited.statusCode).toBe(200)
    expect(limited.body).toEqual(initial.body)
    expect(limited.headers['X-ArcSplit-Data-Source']).toBe('stale-cache')
    expect(limited.headers['Cache-Control']).toBe('no-store')
  })

  it('logs only the exception name for production fetch failures', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cursor = `https://api.zerion.io/v1/wallets/${wallet}/transactions/?page%5Bafter%5D=private-cursor-value`
    const requestUrl = cursor
    const fetcher: typeof fetch = vi.fn(async () => {
      throw new TypeError(
        `fetch failed for ${requestUrl} with ${apiKey} and ${ARCSPLIT_MAINNET_ANALYTICS_ADDRESS} Authorization raw-upstream-body`,
      )
    })
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
        cursor,
      },
    }, result.response, apiKey, fetcher)

    expect(result.statusCode).toBe(502)
    expect(result.body).toEqual({ error: 'Zerion transaction discovery failed.' })
    expect(warn).toHaveBeenCalledWith(
      '[zerion-transactions] upstream request diagnostic',
      {
        upstreamResponseReceived: false,
        statusCode: null,
        outcome: 'fetch-failed',
        detail: 'TypeError',
      },
    )
    const logged = JSON.stringify(warn.mock.calls)
    for (const sensitiveValue of [
      apiKey,
      wallet,
      ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      cursor,
      requestUrl,
      'Authorization',
      'raw-upstream-body',
    ]) {
      expect(logged).not.toContain(sensitiveValue)
    }
  })

  it('requires the server-side API key and does not call Zerion when it is absent', async () => {
    const fetcher: typeof fetch = vi.fn()
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    }, result.response, undefined, fetcher)

    expect(result.statusCode).toBe(503)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('logs only the 503 branch and key-presence boolean in development', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetcher: typeof fetch = vi.fn()
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    }, result.response, undefined, fetcher)

    expect(result.statusCode).toBe(503)
    expect(warn).toHaveBeenCalledWith(
      '[zerion-transactions] 503 branch: missing ZERION_API_KEY; key present:',
      false,
    )
    expect(JSON.stringify(result.body)).not.toContain('ZERION_API_KEY')
  })

  it('reads ZERION_API_KEY from process.env when no key argument is provided', async () => {
    vi.stubEnv('ZERION_API_KEY', 'test-environment-key')
    const fetcher: typeof fetch = vi.fn(async () => jsonResponse(zerionPage([], null)))
    const result = createApiResponse()

    await handleZerionTransactions({
      method: 'GET',
      query: {
        address: wallet,
        contract: ARCSPLIT_MAINNET_ANALYTICS_ADDRESS,
      },
    }, result.response, undefined, fetcher)

    expect(result.statusCode).toBe(200)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
