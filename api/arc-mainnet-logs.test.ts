import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseAbiItem, toEventSelector } from 'viem'
import handler from './arc-mainnet-logs'

const contractAddress = '0xF13199D9bbf965eE10f41b531Ee4aa660bB54738'
const payer = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const distributedTopic = toEventSelector(
  parseAbiItem('event Distributed(address indexed payer, uint256 totalAmount, uint256 recipientCount)'),
)

function createResponse() {
  const result = {
    statusCode: 0,
    body: undefined as unknown,
  }
  return {
    result,
    response: {
      status(code: number) {
        result.statusCode = code
        return this
      },
      json(body: unknown) {
        result.body = body
      },
    },
  }
}

function validEtherscanLog() {
  return {
    address: contractAddress.toLowerCase(),
    blockNumber: '0x1',
    blockHash: `0x${'b'.repeat(64)}`,
    logIndex: '0x0',
    transactionHash: `0x${'a'.repeat(64)}`,
    data: `0x${'0'.repeat(128)}`,
    topics: [
      distributedTopic,
      `0x${payer.slice(2).padStart(64, '0')}`,
    ],
  }
}

function etherscanSuccess(result: unknown) {
  return new Response(JSON.stringify({ status: '1', message: 'OK', result }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Arc Mainnet Etherscan logs API', () => {
  it('uses the V2 Arc Mainnet endpoint and filters contract plus indexed payer', async () => {
    vi.stubEnv('ETHERSCAN_API_KEY', 'server-only-test-key')
    const fetchMock = vi.fn((_input: string | URL | Request) =>
      etherscanSuccess([validEtherscanLog()]))
    vi.stubGlobal('fetch', fetchMock)
    const { response, result } = createResponse()

    await handler({
      method: 'POST',
      body: { contractAddress, payer, fromBlock: '12', toBlock: '20' },
    }, response)

    expect(result.statusCode).toBe(200)
    expect(result.body).toEqual({ logs: [validEtherscanLog()] })
    const request = fetchMock.mock.calls[0]?.[0]
    const requestUrl = new URL(typeof request === 'string'
      ? request
      : request instanceof URL
        ? request.href
        : request?.url ?? '')
    expect(requestUrl.origin + requestUrl.pathname).toBe('https://api.etherscan.io/v2/api')
    expect(Object.fromEntries(requestUrl.searchParams)).toMatchObject({
      chainid: '5042',
      module: 'logs',
      action: 'getLogs',
      fromBlock: '12',
      toBlock: '20',
      address: contractAddress,
      topic1: `0x${payer.slice(2).padStart(64, '0')}`,
      topic0_1_opr: 'and',
      apikey: 'server-only-test-key',
    })
    expect(JSON.stringify(result.body)).not.toContain('server-only-test-key')
  })

  it('returns a configuration error without calling Etherscan when the key is missing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { response, result } = createResponse()

    await handler({
      method: 'POST',
      body: { contractAddress, payer, fromBlock: '1', toBlock: '1' },
    }, response)

    expect(result.statusCode).toBe(503)
    expect(result.body).toEqual({ error: 'Mainnet analytics is not configured.' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns a safe error response when Etherscan reports an API error', async () => {
    vi.stubEnv('ETHERSCAN_API_KEY', 'server-only-test-key')
    vi.stubGlobal('fetch', vi.fn((_input: string | URL | Request) => new Response(JSON.stringify({
      status: '0',
      message: 'NOTOK',
      result: 'Invalid API Key',
    }), { status: 200 })))
    const { response, result } = createResponse()

    await handler({
      method: 'POST',
      body: { contractAddress, payer, fromBlock: '1', toBlock: '1' },
    }, response)

    expect(result.statusCode).toBe(502)
    expect(result.body).toEqual({ error: 'Could not load Arc Mainnet analytics logs.' })
    expect(JSON.stringify(result.body)).not.toContain('server-only-test-key')
  })

  it('recursively splits a range when Etherscan returns exactly 1,000 logs', async () => {
    vi.stubEnv('ETHERSCAN_API_KEY', 'server-only-test-key')
    const urls: URL[] = []
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const requestUrl = new URL(typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url)
      urls.push(requestUrl)
      return etherscanSuccess(urls.length === 1
        ? Array.from({ length: 1_000 }, validEtherscanLog)
        : [])
    })
    vi.stubGlobal('fetch', fetchMock)
    const { response, result } = createResponse()

    await handler({
      method: 'POST',
      body: { contractAddress, payer, fromBlock: '10', toBlock: '13' },
    }, response)

    expect(result.statusCode).toBe(200)
    expect(result.body).toEqual({ logs: [] })
    expect(urls.map((url) => [url.searchParams.get('fromBlock'), url.searchParams.get('toBlock')]))
      .toEqual([['10', '13'], ['10', '11'], ['12', '13']])
  })
})
