import { useCallback, useEffect, useState } from 'react'
import { usePublicClient } from 'wagmi'
import { ARC_MAINNET_CHAIN_ID, ARC_TESTNET_CHAIN_ID, getArcNetwork } from '@/utils/arcsplit'
import {
  readLiveOnchainScanCache,
  readOnchainScanCache,
  scanOnchainDistributions,
} from '@/utils/onchainAnalytics'
import type {
  OnchainCacheReadResult,
  OnchainDistributionRecord,
  OnchainScanOptions,
  OnchainScanProgress,
  OnchainScanResult,
} from '@/utils/onchainAnalytics'
import type { Address } from 'viem'

export interface OnchainContractScanState {
  contractAddress: Address
  status: 'pending' | 'scanning' | 'verified' | 'failed'
  progress?: OnchainScanProgress
  error?: string
}

export type OnchainAnalyticsState =
  | { status: 'idle'; contextKey: string }
  | {
    status: 'loading'
    contextKey: string
    progress: OnchainScanProgress
    contracts: OnchainContractScanState[]
    snapshot?: OnchainScanResult
    cacheWarning?: string
  }
  | {
    status: 'ready'
    contextKey: string
    records: OnchainDistributionRecord[]
    deploymentBlock: bigint
    deploymentTimestamp?: number
    scannedThroughBlock: bigint
    scannedThroughHash?: `0x${string}`
    lastSyncedAt?: number
    cacheWarning?: string
  }
  | {
    status: 'partial'
    contextKey: string
    records: OnchainDistributionRecord[]
    deploymentBlock: bigint
    deploymentTimestamp?: number
    scannedThroughBlock: bigint
    scannedThroughHash?: `0x${string}`
    lastSyncedAt?: number
    warning: string
    progress: OnchainScanProgress
    contracts: OnchainContractScanState[]
    isScanning: boolean
    verifiedContractCount: number
    syncError?: boolean
    unverifiedReceipts?: NonNullable<OnchainScanResult['unverifiedReceipts']>
  }
  | {
    status: 'error'
    contextKey: string
    message: string
    snapshot?: OnchainScanResult
    cacheWarning?: string
  }

const initialProgress: OnchainScanProgress = {
  phase: 'discovering',
  blocksScanned: 0n,
  totalBlocks: 0n,
  receiptsChecked: 0,
  totalReceipts: 0,
}

const EMPTY_CONTRACT_ADDRESSES: readonly Address[] = []

function analyticsFailureMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message.toLowerCase() : ''
  return /rate limit|too many requests/.test(detail)
    ? 'Analytics is temporarily rate limited. Please try again shortly.'
    : 'Analytics could not be updated. Please try again.'
}

function combineSnapshots(
  results: Array<OnchainScanResult | undefined>,
  contractAddresses: readonly Address[],
  warnings: Array<string | undefined> = [],
  warnOnMissingContracts = true,
): OnchainCacheReadResult {
  const snapshots: Array<{ snapshot: OnchainScanResult; contractAddress: Address }> = []
  results.forEach((snapshot, index) => {
    if (!snapshot) return
    const contractAddress = contractAddresses[index]
    if (!contractAddress) throw new Error('An ArcSplit analytics snapshot has no matching contract address.')
    snapshots.push({ snapshot, contractAddress })
  })
  const warningMessages = warnings.filter((warning): warning is string => !!warning)
  const syncWarnings = snapshots.flatMap(({ snapshot }) =>
    snapshot.syncWarning ? [snapshot.syncWarning] : [],
  )
  warningMessages.push(...syncWarnings)
  if (snapshots.length === 0) {
    return warningMessages.length ? { warning: [...new Set(warningMessages)].join(' ') } : {}
  }
  if (warnOnMissingContracts && snapshots.length < contractAddresses.length) {
    warningMessages.push(
      `Only ${snapshots.length} of ${contractAddresses.length} configured ArcSplit contract caches are available; this cached snapshot is partial.`,
    )
  }

  const coverages = snapshots.map(({ snapshot, contractAddress }) => ({
    contractAddress,
    deploymentBlock: snapshot.coverage.deploymentBlock,
    ...(snapshot.coverage.deploymentTimestamp === undefined
      ? {}
      : { deploymentTimestamp: snapshot.coverage.deploymentTimestamp }),
    scannedThroughBlock: snapshot.coverage.scannedThroughBlock,
  }))
  const deploymentTimestamps = coverages.flatMap((coverage) =>
    coverage.deploymentTimestamp === undefined ? [] : [coverage.deploymentTimestamp],
  )
  const syncTimestamps = snapshots.flatMap(({ snapshot }) =>
    snapshot.lastSyncedAt === undefined ? [] : [snapshot.lastSyncedAt],
  )
  const records = new Map<string, OnchainDistributionRecord>()
  const pendingReceipts = new Map<string, NonNullable<OnchainScanResult['pendingReceipts']>[number]>()
  const unverifiedReceipts = new Map<
    string,
    NonNullable<OnchainScanResult['unverifiedReceipts']>[number]
  >()
  for (const { snapshot } of snapshots) {
    for (const record of snapshot.records) records.set(record.id, record)
    for (const event of snapshot.pendingReceipts ?? []) {
      pendingReceipts.set(`${event.transactionHash.toLowerCase()}:${event.logIndex}`, event)
    }
    for (const receipt of snapshot.unverifiedReceipts ?? []) {
      unverifiedReceipts.set(
        `${receipt.txHash.toLowerCase()}:${receipt.blockNumber}`,
        receipt,
      )
    }
  }
  if (unverifiedReceipts.size > 0) {
    warningMessages.push(
      `${unverifiedReceipts.size} transaction receipt${unverifiedReceipts.size === 1 ? '' : 's'} remain unverified and are excluded from verified totals; Analytics will retry them during synchronization.`,
    )
  }
  const combined: OnchainScanResult = {
    records: [...records.values()].sort((first, second) =>
      first.blockNumber < second.blockNumber
        ? -1
        : first.blockNumber > second.blockNumber
          ? 1
          : first.logIndex - second.logIndex,
    ),
    ...(pendingReceipts.size === 0 ? {} : { pendingReceipts: [...pendingReceipts.values()] }),
    ...(unverifiedReceipts.size === 0 ? {} : { unverifiedReceipts: [...unverifiedReceipts.values()] }),
    ...(syncTimestamps.length ? { lastSyncedAt: Math.min(...syncTimestamps) } : {}),
    coverage: {
      deploymentBlock: coverages.reduce(
        (minimum, coverage) => coverage.deploymentBlock < minimum ? coverage.deploymentBlock : minimum,
        coverages[0]!.deploymentBlock,
      ),
      ...(deploymentTimestamps.length
        ? { deploymentTimestamp: Math.min(...deploymentTimestamps) }
        : {}),
      scannedThroughBlock: coverages.reduce(
        (minimum, coverage) => coverage.scannedThroughBlock < minimum ? coverage.scannedThroughBlock : minimum,
        coverages[0]!.scannedThroughBlock,
      ),
      contracts: coverages,
      expectedContractCount: contractAddresses.length,
    },
  }
  const warning = [...new Set(warningMessages)].join(' ') || undefined
  const syncWarning = [...new Set(syncWarnings)].join(' ') || undefined
  return {
    snapshot: {
      ...combined,
      ...(warning ? { cacheWarning: warning } : {}),
      ...(syncWarning ? { syncWarning } : {}),
    },
    ...(warning ? { warning } : {}),
  }
}

function aggregateProgress(progresses: readonly OnchainScanProgress[]): OnchainScanProgress {
  const phase = progresses.some((progress) => progress.phase === 'discovering')
    ? 'discovering'
    : progresses.some((progress) => progress.phase === 'revalidating')
      ? 'revalidating'
      : progresses.some((progress) => progress.phase === 'scanning')
        ? 'scanning'
        : progresses.some((progress) => progress.phase === 'verifying')
          ? 'verifying'
          : 'confirming'
  const phaseProgress = progresses.filter((progress) => progress.phase === phase)
  const fromBlocks = phaseProgress.flatMap((progress) =>
    progress.fromBlock === undefined ? [] : [progress.fromBlock],
  )
  const toBlocks = phaseProgress.flatMap((progress) =>
    progress.toBlock === undefined ? [] : [progress.toBlock],
  )
  return {
    phase,
    ...(fromBlocks.length ? { fromBlock: fromBlocks.reduce((min, value) => value < min ? value : min) } : {}),
    ...(toBlocks.length ? { toBlock: toBlocks.reduce((max, value) => value > max ? value : max) } : {}),
    blocksScanned: phaseProgress.reduce((sum, progress) => sum + progress.blocksScanned, 0n),
    totalBlocks: phaseProgress.reduce((sum, progress) => sum + progress.totalBlocks, 0n),
    receiptsChecked: phaseProgress.reduce((sum, progress) => sum + progress.receiptsChecked, 0),
    totalReceipts: phaseProgress.reduce((sum, progress) => sum + progress.totalReceipts, 0),
  }
}

async function scanContractSet(
  client: Parameters<typeof scanOnchainDistributions>[0],
  options: Omit<OnchainScanOptions, 'contractAddress' | 'onProgress'> & {
    contractAddresses: readonly Address[]
    onProgress?: OnchainScanOptions['onProgress']
    onContractProgress?: (index: number, progress: OnchainScanProgress) => void
    onContractResult?: (index: number, result: OnchainScanResult) => void
    onContractFailure?: (index: number, message: string) => void
  },
): Promise<OnchainCacheReadResult> {
  if (options.contractAddresses.length === 0) {
    throw new Error('No ArcSplit analytics contract addresses are configured for this network.')
  }
  const results = Array.from(
    { length: options.contractAddresses.length },
    (): OnchainScanResult | undefined => undefined,
  )
  const failures: Array<{ contractAddress: Address; message: string }> = []
  const progressByIndex = new Map<number, OnchainScanProgress>()
  const settledIndexes = new Set<number>()
  let nextIndex = 0
  const emitAggregateProgress = () => {
    const activeProgress = options.contractAddresses.flatMap((_, index) =>
      settledIndexes.has(index)
        ? []
        : [progressByIndex.get(index) ?? initialProgress],
    )
    if (activeProgress.length) options.onProgress?.(aggregateProgress(activeProgress))
  }
  const worker = async (): Promise<void> => {
    while (nextIndex < options.contractAddresses.length) {
      const index = nextIndex
      nextIndex += 1
      const contractAddress = options.contractAddresses[index]
      if (!contractAddress) throw new Error('An ArcSplit analytics contract address is missing.')
      try {
        const result = await scanOnchainDistributions(client, {
          chainId: options.chainId,
          networkName: options.networkName,
          contractAddress,
          payer: options.payer,
          forceRescan: options.forceRescan,
          onProgress: (progress) => {
            progressByIndex.set(index, progress)
            options.onContractProgress?.(index, progress)
            emitAggregateProgress()
          },
        })
        results[index] = result
        settledIndexes.add(index)
        options.onContractResult?.(index, result)
        emitAggregateProgress()
      } catch (error) {
        settledIndexes.add(index)
        const message = error instanceof Error ? error.message : String(error)
        failures.push({
          contractAddress,
          message,
        })
        options.onContractFailure?.(index, message)
        emitAggregateProgress()
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(2, options.contractAddresses.length) },
      () => worker(),
    ),
  )
  if (failures.length === options.contractAddresses.length) {
    throw new Error(failures.map(({ message }) => message).join(' | '))
  }
  const failureWarning = failures.length
    ? `Missing successful analytics data for ${failures.length} of ${options.contractAddresses.length} configured contracts.`
    : undefined
  return combineSnapshots(
    results,
    options.contractAddresses,
    [
      ...results.map((result) => result?.cacheWarning),
      failureWarning,
    ],
    false,
  )
}

export function useOnchainAnalytics(
  accountAddress: `0x${string}` | undefined,
  chainId: number | undefined,
) {
  const network = getArcNetwork(chainId)
  const supportedChainId = chainId === ARC_MAINNET_CHAIN_ID
    ? ARC_MAINNET_CHAIN_ID
    : chainId === ARC_TESTNET_CHAIN_ID
      ? ARC_TESTNET_CHAIN_ID
      : undefined
  const publicClient = usePublicClient(supportedChainId ? { chainId: supportedChainId } : {})
  const analyticsContractAddresses = network?.analyticsContractAddresses ?? EMPTY_CONTRACT_ADDRESSES
  const contextKey = `${accountAddress?.toLowerCase() ?? 'disconnected'}:${chainId ?? 'unsupported'}:${analyticsContractAddresses.map((address) => address.toLowerCase()).join(',') || 'no-contract'}`
  const [request, setRequest] = useState({ id: 0, contextKey: '', forceRescan: false })
  const [state, setState] = useState<OnchainAnalyticsState>({
    status: 'idle',
    contextKey: '',
  })

  useEffect(() => {
    let active = true
    if (!accountAddress || !network) {
      setState({ status: 'idle', contextKey })
      return () => { active = false }
    }

    const forceRescan = request.contextKey === contextKey && request.forceRescan
    const cacheReadStartedAt = performance.now()
    const cachedReads = analyticsContractAddresses.map((contractAddress) => readOnchainScanCache({
      chainId: network.chainId,
      networkName: network.name,
      contractAddress,
      payer: accountAddress,
    }))
    const liveReads = analyticsContractAddresses.map((contractAddress) => readLiveOnchainScanCache({
      chainId: network.chainId,
      networkName: network.name,
      contractAddress,
      payer: accountAddress,
    }))
    const liveCacheContractCount = liveReads.filter((liveRead) => liveRead.snapshot !== undefined).length
    if (import.meta.env.DEV && liveCacheContractCount > 0) {
      console.debug('[ArcSplit analytics timing]', {
        event: 'live_verified_cache_available',
        durationMs: Math.round((performance.now() - cacheReadStartedAt) * 100) / 100,
        verifiedContractCount: liveCacheContractCount,
      })
    }
    const cached = combineSnapshots(
      cachedReads.map((cachedRead) => cachedRead.snapshot),
      analyticsContractAddresses,
      cachedReads.map((cachedRead) => cachedRead.warning),
    )
    const staleSnapshot = cached.snapshot
    const staleCacheWarning = cached.warning
    const contractStates: OnchainContractScanState[] = analyticsContractAddresses.map(
      (contractAddress, index): OnchainContractScanState => ({
        contractAddress,
        status: liveReads[index]?.snapshot || cachedReads[index]?.verified ? 'scanning' : 'pending',
      }),
    )
    const verifiedResults: Array<OnchainScanResult | undefined> = liveReads.map(
      (liveRead, index) => liveRead.snapshot
        ?? (cachedReads[index]?.verified ? cachedReads[index].snapshot : undefined),
    )
    let currentProgress = { ...initialProgress }
    const publishScanProgress = () => {
      const contracts = contractStates.map((contract) => ({ ...contract }))
      const combinedVerified = combineSnapshots(
        verifiedResults,
        analyticsContractAddresses,
        [],
        false,
      ).snapshot
      const isScanning = contracts.some((contract) =>
        contract.status === 'pending' || contract.status === 'scanning',
      )

      if (combinedVerified) {
        const verifiedCount = verifiedResults.filter((result) => result !== undefined).length
        const pending = contracts
          .filter((contract, index) =>
            !verifiedResults[index] && (contract.status === 'pending' || contract.status === 'scanning'),
          )
          .map((contract) => contract.contractAddress)
        const failedContracts = contracts.filter((contract) => contract.status === 'failed')
        const failedCount = failedContracts.length
        const hasRateLimitedFailure = failedContracts.some((contract) =>
          /rate limit|too many requests/i.test(contract.error ?? ''),
        )
        setState({
          status: 'partial',
          contextKey,
          records: combinedVerified.records,
          deploymentBlock: combinedVerified.coverage.deploymentBlock,
          ...(combinedVerified.coverage.deploymentTimestamp === undefined
            ? {}
            : { deploymentTimestamp: combinedVerified.coverage.deploymentTimestamp }),
          scannedThroughBlock: combinedVerified.coverage.scannedThroughBlock,
          ...(combinedVerified.lastSyncedAt === undefined
            ? {}
            : { lastSyncedAt: combinedVerified.lastSyncedAt }),
          ...(combinedVerified.coverage.scannedThroughHash
            ? { scannedThroughHash: combinedVerified.coverage.scannedThroughHash }
            : {}),
          warning: [
            isScanning
              ? `Verified data is available for ${verifiedCount} of ${analyticsContractAddresses.length} configured contracts while synchronization continues.`
              : `Verified data is available for ${verifiedCount} of ${analyticsContractAddresses.length} configured contracts.`,
            ...(pending.length ? [`Still scanning: ${pending.join(', ')}.`] : []),
            ...(failedCount
              ? [hasRateLimitedFailure
                ? 'Analytics is temporarily rate limited.'
                : `${failedCount} configured contract scan${failedCount === 1 ? '' : 's'} failed.`]
              : []),
            ...(combinedVerified.unverifiedReceipts?.length
              ? [`${combinedVerified.unverifiedReceipts.length} transaction receipt(s) remain unverified and are excluded from verified totals.`]
              : []),
          ].join(' '),
          progress: currentProgress,
          contracts,
          isScanning,
          verifiedContractCount: verifiedCount,
          ...(combinedVerified.unverifiedReceipts?.length
            ? { unverifiedReceipts: combinedVerified.unverifiedReceipts }
            : {}),
        })
        return
      }

      setState({
        status: 'loading',
        contextKey,
        progress: currentProgress,
        contracts,
        ...(staleSnapshot ? { snapshot: staleSnapshot } : {}),
        ...(staleCacheWarning ? { cacheWarning: staleCacheWarning } : {}),
      })
    }
    const preserveLiveSnapshot = (warning: string): boolean => {
      const liveSnapshot = combineSnapshots(
        verifiedResults,
        analyticsContractAddresses,
        [],
        false,
      ).snapshot
      if (!liveSnapshot) return false
      setState({
        status: 'partial',
        contextKey,
        records: liveSnapshot.records,
        deploymentBlock: liveSnapshot.coverage.deploymentBlock,
        ...(liveSnapshot.coverage.deploymentTimestamp === undefined
          ? {}
          : { deploymentTimestamp: liveSnapshot.coverage.deploymentTimestamp }),
        scannedThroughBlock: liveSnapshot.coverage.scannedThroughBlock,
        ...(liveSnapshot.lastSyncedAt === undefined
          ? {}
          : { lastSyncedAt: liveSnapshot.lastSyncedAt }),
        ...(liveSnapshot.coverage.scannedThroughHash
          ? { scannedThroughHash: liveSnapshot.coverage.scannedThroughHash }
          : {}),
        warning,
        progress: currentProgress,
        contracts: contractStates.map((contract) => ({ ...contract })),
        isScanning: false,
        verifiedContractCount: verifiedResults.filter((result) => result !== undefined).length,
        syncError: true,
        ...(liveSnapshot.unverifiedReceipts?.length
          ? { unverifiedReceipts: liveSnapshot.unverifiedReceipts }
          : {}),
      })
      return true
    }
    if (verifiedResults.some((result) => result !== undefined)) {
      publishScanProgress()
    } else {
      setState({
        status: 'loading',
        contextKey,
        progress: { ...initialProgress },
        contracts: contractStates.map((contract) => ({ ...contract })),
        ...(staleSnapshot ? { snapshot: staleSnapshot } : {}),
        ...(staleCacheWarning ? { cacheWarning: staleCacheWarning } : {}),
      })
    }
    if (!publicClient || publicClient.chain?.id !== chainId) {
      const message = `No read-only RPC client is available for ${network.name}.`
      if (!preserveLiveSnapshot(`${message} Previously verified results are preserved.`)) {
        setState({
          status: 'error',
          contextKey,
          message,
          ...(staleSnapshot ? { snapshot: staleSnapshot } : {}),
          ...(staleCacheWarning ? { cacheWarning: staleCacheWarning } : {}),
        })
      }
      return () => { active = false }
    }

    const synchronizationStartedAt = performance.now()
    void scanContractSet(publicClient, {
      chainId,
      networkName: network.name,
      contractAddresses: analyticsContractAddresses,
      payer: accountAddress,
      forceRescan,
      onProgress: (progress) => {
        if (!active) return
        currentProgress = progress
        publishScanProgress()
      },
      onContractProgress: (index, progress) => {
        if (!active) return
        const current = contractStates[index]
        if (!current) return
        contractStates[index] = {
          ...current,
          status: 'scanning',
          progress,
        }
        publishScanProgress()
      },
      onContractResult: (index, result) => {
        if (!active) return
        const current = contractStates[index]
        if (!current) return
        verifiedResults[index] = result
        contractStates[index] = { ...current, status: 'verified' }
        publishScanProgress()
      },
      onContractFailure: (index, message) => {
        if (!active) return
        const current = contractStates[index]
        if (!current) return
        contractStates[index] = { ...current, status: 'failed', error: message }
        publishScanProgress()
      },
    }).then((combined) => {
      if (!active) return
      if (import.meta.env.DEV) {
        console.debug('[ArcSplit analytics timing]', {
          event: 'contract_set_sync_complete',
          durationMs: Math.round((performance.now() - synchronizationStartedAt) * 100) / 100,
          contractCount: analyticsContractAddresses.length,
          failedContractCount: contractStates.filter((contract) => contract.status === 'failed').length,
        })
      }
      const liveSnapshot = combineSnapshots(
        verifiedResults,
        analyticsContractAddresses,
        [],
        false,
      ).snapshot
      const result = liveSnapshot ?? combined.snapshot
      if (!result) throw new Error(combined.warning ?? 'ArcSplit analytics scans returned no verified snapshot.')
      const hasUnverifiedReceipts = (result.unverifiedReceipts?.length ?? 0) > 0
      const hasSyncWarning = Boolean(result.syncWarning)
      if (
        combined.warning?.includes('Missing successful analytics data')
        || hasUnverifiedReceipts
        || hasSyncWarning
      ) {
        setState({
          status: 'partial',
          contextKey,
          records: result.records,
          deploymentBlock: result.coverage.deploymentBlock,
          ...(result.coverage.deploymentTimestamp === undefined
            ? {}
            : { deploymentTimestamp: result.coverage.deploymentTimestamp }),
          scannedThroughBlock: result.coverage.scannedThroughBlock,
          ...(result.lastSyncedAt === undefined ? {} : { lastSyncedAt: result.lastSyncedAt }),
          ...(result.coverage.scannedThroughHash ? { scannedThroughHash: result.coverage.scannedThroughHash } : {}),
          warning: result.syncWarning ?? combined.warning
            ?? 'Some transaction receipts are unavailable. Those records remain unverified and are excluded from totals.',
          progress: currentProgress,
          contracts: contractStates.map((contract) => ({ ...contract })),
          isScanning: false,
          verifiedContractCount: verifiedResults.filter((snapshot) => snapshot !== undefined).length,
          ...(combined.warning?.includes('Missing successful analytics data')
            ? { syncError: true }
            : {}),
          ...(hasSyncWarning ? { syncError: true } : {}),
          ...(result.unverifiedReceipts?.length
            ? { unverifiedReceipts: result.unverifiedReceipts }
            : {}),
        })
        return
      }
      setState({
        status: 'ready',
        contextKey,
        records: result.records,
        deploymentBlock: result.coverage.deploymentBlock,
        ...(result.coverage.deploymentTimestamp === undefined
          ? {}
          : { deploymentTimestamp: result.coverage.deploymentTimestamp }),
        scannedThroughBlock: result.coverage.scannedThroughBlock,
        ...(result.lastSyncedAt === undefined ? {} : { lastSyncedAt: result.lastSyncedAt }),
        ...(result.coverage.scannedThroughHash ? { scannedThroughHash: result.coverage.scannedThroughHash } : {}),
        ...(combined.warning || result.cacheWarning
          ? { cacheWarning: combined.warning ?? result.cacheWarning }
          : {}),
      })
    }).catch((error: unknown) => {
      if (!active) return
      if (import.meta.env.DEV) {
        console.debug('[ArcSplit analytics timing]', {
          event: 'contract_set_sync_failed',
          durationMs: Math.round((performance.now() - synchronizationStartedAt) * 100) / 100,
          contractCount: analyticsContractAddresses.length,
        })
      }
      const message = analyticsFailureMessage(error)
      if (preserveLiveSnapshot(`${message} Previously verified activity is still shown.`)) return
      setState({
        status: 'error',
        contextKey,
        message,
        ...(staleSnapshot ? { snapshot: staleSnapshot } : {}),
        ...(staleCacheWarning ? { cacheWarning: staleCacheWarning } : {}),
      })
    })

    return () => { active = false }
  }, [
    accountAddress,
    analyticsContractAddresses,
    chainId,
    contextKey,
    network,
    publicClient,
    request,
  ])

  const refresh = useCallback(() => setRequest((current) => ({
    id: current.id + 1,
    contextKey,
    forceRescan: false,
  })), [contextKey])
  const rescan = useCallback(() => setRequest((current) => ({
    id: current.id + 1,
    contextKey,
    forceRescan: true,
  })), [contextKey])
  const currentState: OnchainAnalyticsState = state.contextKey === contextKey
    ? state
    : {
      status: 'loading',
      contextKey,
      progress: { ...initialProgress },
      contracts: analyticsContractAddresses.map((contractAddress) => ({
        contractAddress,
        status: 'pending',
      })),
    }

  return { state: currentState, retry: refresh, refresh, rescan, network }
}
