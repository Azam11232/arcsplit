import { isAddress, parseAbiItem, toEventSelector } from 'viem'

const ETHERSCAN_V2_URL = 'https://api.etherscan.io/v2/api'
const ARC_MAINNET_CHAIN_ID = 5042
const ARCSPLIT_MAINNET_ADDRESS = '0xf13199d9bbf965ee10f41b531ee4aa660bb54738'
const MAX_LOGS_PER_RESPONSE = 1_000
const MAX_BLOCK_RANGE = 10_000n

const distributedTopic = toEventSelector(
  parseAbiItem('event Distributed(address indexed payer, uint256 totalAmount, uint256 recipientCount)'),
)

interface ApiRequest {
  method?: string
  body?: unknown
}

interface ApiResponse {
  status(code: number): ApiResponse
  json(body: unknown): void
}

interface EtherscanLog {
  address: string
  blockNumber: string
  blockHash: string
  logIndex: string
  transactionHash: string
  data: string
  topics: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value)
}

function validHexData(value: unknown): value is string {
  return typeof value === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(value)
}

function parseLog(value: unknown, contractAddress: string, payerTopic: string): EtherscanLog {
  if (!isRecord(value)
    || typeof value.address !== 'string'
    || !isAddress(value.address)
    || value.address.toLowerCase() !== contractAddress.toLowerCase()
    || typeof value.blockNumber !== 'string'
    || !/^0x[0-9a-f]+$/i.test(value.blockNumber)
    || !validHash(value.blockHash)
    || typeof value.logIndex !== 'string'
    || !/^0x[0-9a-f]+$/i.test(value.logIndex)
    || !validHash(value.transactionHash)
    || !validHexData(value.data)
    || !Array.isArray(value.topics)
    || !value.topics.every(validHash)
    || value.topics[0]?.toLowerCase() !== distributedTopic.toLowerCase()
    || value.topics[1]?.toLowerCase() !== payerTopic.toLowerCase()) {
    throw new Error('Etherscan returned an invalid ArcSplit log.')
  }

  return {
    address: value.address,
    blockNumber: value.blockNumber,
    blockHash: value.blockHash,
    logIndex: value.logIndex,
    transactionHash: value.transactionHash,
    data: value.data,
    topics: value.topics,
  }
}

function parseRequest(body: unknown): {
  contractAddress: string
  payer: string
  fromBlock: bigint
  toBlock: bigint
} | undefined {
  if (!isRecord(body)
    || typeof body.contractAddress !== 'string'
    || !isAddress(body.contractAddress)
    || body.contractAddress.toLowerCase() !== ARCSPLIT_MAINNET_ADDRESS
    || typeof body.payer !== 'string'
    || !isAddress(body.payer)
    || typeof body.fromBlock !== 'string'
    || !/^\d{1,78}$/.test(body.fromBlock)
    || typeof body.toBlock !== 'string'
    || !/^\d{1,78}$/.test(body.toBlock)) {
    return undefined
  }

  const fromBlock = BigInt(body.fromBlock)
  const toBlock = BigInt(body.toBlock)
  if (fromBlock > toBlock || toBlock - fromBlock + 1n > MAX_BLOCK_RANGE) {
    return undefined
  }

  return { contractAddress: body.contractAddress, payer: body.payer, fromBlock, toBlock }
}

async function fetchEtherscanRange(
  apiKey: string,
  contractAddress: string,
  payerTopic: string,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<EtherscanLog[]> {
  const params = new URLSearchParams({
    chainid: String(ARC_MAINNET_CHAIN_ID),
    module: 'logs',
    action: 'getLogs',
    fromBlock: fromBlock.toString(),
    toBlock: toBlock.toString(),
    address: contractAddress,
    topic0: distributedTopic,
    topic1: payerTopic,
    topic0_1_opr: 'and',
    apikey: apiKey,
  })
  const response = await fetch(`${ETHERSCAN_V2_URL}?${params}`)
  if (!response.ok) throw new Error('Etherscan log request failed.')

  const result = await response.json() as unknown
  if (!isRecord(result) || !Array.isArray(result.result)) {
    if (isRecord(result) && result.status === '0' && result.result === 'No records found') {
      return []
    }
    throw new Error('Etherscan could not return ArcSplit logs.')
  }

  const logs = result.result.map((log) => parseLog(log, contractAddress, payerTopic))
  if (logs.length < MAX_LOGS_PER_RESPONSE) return logs
  if (fromBlock === toBlock) {
    throw new Error('Etherscan reached its log response limit for a single block.')
  }

  const middleBlock = (fromBlock + toBlock) / 2n
  const firstRange = await fetchEtherscanRange(
    apiKey,
    contractAddress,
    payerTopic,
    fromBlock,
    middleBlock,
  )
  const secondRange = await fetchEtherscanRange(
    apiKey,
    contractAddress,
    payerTopic,
    middleBlock + 1n,
    toBlock,
  )
  return [...firstRange, ...secondRange]
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed.' })
    return
  }

  const input = parseRequest(req.body)
  if (!input) {
    res.status(400).json({ error: 'Invalid ArcSplit log query.' })
    return
  }

  const apiKey = process.env.ETHERSCAN_API_KEY
  if (!apiKey) {
    res.status(503).json({ error: 'Mainnet analytics is not configured.' })
    return
  }

  const payerTopic = `0x${input.payer.slice(2).toLowerCase().padStart(64, '0')}`
  try {
    const logs = await fetchEtherscanRange(
      apiKey,
      input.contractAddress,
      payerTopic,
      input.fromBlock,
      input.toBlock,
    )
    res.status(200).json({ logs })
  } catch {
    res.status(502).json({ error: 'Could not load Arc Mainnet analytics logs.' })
  }
}
