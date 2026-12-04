import { describe, expect, it, vi } from 'vitest'
import { config } from './config'
import {
  ARC_MAINNET_CHAIN_ID,
  ARC_TESTNET_CHAIN_ID,
  ARCSPLIT_FIXED_ABI,
  ARCSPLIT_MAINNET_NEXT_ADDRESS,
  getArcNetwork,
} from './utils/arcsplit'
import { getSupportedArcChains } from './config'

describe('ArcSplit supported networks', () => {
  it('uses Arc Mainnet as the primary network and retains Arc Testnet in development', () => {
    expect(getSupportedArcChains(false).map(({ id }) => id)).toEqual([
      ARC_MAINNET_CHAIN_ID,
      ARC_TESTNET_CHAIN_ID,
    ])
    expect(getSupportedArcChains(true).map(({ id }) => id)).toEqual([
      ARC_MAINNET_CHAIN_ID,
    ])
    expect(config.chains.map(({ id }) => id)).toContain(ARC_MAINNET_CHAIN_ID)
    expect(getArcNetwork(ARC_TESTNET_CHAIN_ID)).toMatchObject({
      chainId: ARC_TESTNET_CHAIN_ID,
      contractAddress: '0x0c4DC391c39641B5DEa9304454B99B37c9FFFb35',
    })
    expect(getArcNetwork(ARC_MAINNET_CHAIN_ID)?.contractAddress).toBe(
      ARCSPLIT_MAINNET_NEXT_ADDRESS,
    )
    expect(ARCSPLIT_FIXED_ABI.some((item) =>
      item.type === 'function' &&
      item.name === 'distributeFixedAmounts' &&
      item.inputs.map(({ type }) => type).join(',') === 'address[],uint256[]',
    )).toBe(true)
  })

  it('does not offer Ethereum as a supported ArcSplit network', () => {
    expect(config.chains.map(({ id }) => Number(id))).not.toContain(1)
    expect(getArcNetwork(1)).toBeUndefined()
  })

  it('serializes configured Mainnet requests into one JSON-RPC HTTP batch', async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body
      if (typeof body !== 'string') throw new Error('Expected a serialized JSON-RPC batch body.')
      const requestBatch = JSON.parse(body) as Array<{
        id: string | number
        method: string
      }>
      const responseBatch = [...requestBatch].reverse().map(({ id, method }) => ({
        jsonrpc: '2.0',
        id,
        result: method === 'eth_chainId' ? '0x13b2' : '0x20fe49b',
      }))
      return Promise.resolve(new Response(JSON.stringify(responseBatch), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      const client = config.getClient({ chainId: ARC_MAINNET_CHAIN_ID })
      const [chainId, blockNumber] = await Promise.all([
        client.request({ method: 'eth_chainId' }),
        client.request({ method: 'eth_blockNumber' }),
      ])
      const body = fetchMock.mock.calls[0]?.[1]?.body
      if (typeof body !== 'string') throw new Error('Expected a serialized JSON-RPC batch body.')
      const requestBatch = JSON.parse(body) as Array<{
        id: string | number
        method: string
      }>

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(fetchMock.mock.calls[0]?.[0]).toBe('https://rpc.mainnet.arc.io/')
      expect(requestBatch.map(({ method }) => method).sort()).toEqual([
        'eth_blockNumber',
        'eth_chainId',
      ])
      expect(new Set(requestBatch.map(({ id }) => id)).size).toBe(2)
      expect(chainId).toBe('0x13b2')
      expect(blockNumber).toBe('0x20fe49b')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
