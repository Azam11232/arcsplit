const MIN_REQUEST_INTERVAL_MS = 1_100
const RESET_SAFETY_MARGIN_MS = 250
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5_000

export class ZerionRateLimitError extends Error {
  constructor(
    readonly retryAfter: string | null,
    readonly secondReset: string | null,
  ) {
    super('Zerion transaction discovery is temporarily rate limited.')
    this.name = 'ZerionRateLimitError'
  }
}

function retryAfterDelayMs(value: string | null, now: number): number | undefined {
  const normalized = value?.trim()
  if (!normalized || normalized.length > 64) return undefined

  if (/^\d{1,10}(?:\.\d{1,3})?$/.test(normalized)) {
    const delay = Math.ceil(Number(normalized) * 1_000)
    return Number.isSafeInteger(delay) ? delay : undefined
  }

  const retryAt = Date.parse(normalized)
  return Number.isNaN(retryAt) ? undefined : Math.max(0, retryAt - now)
}

function secondResetDelayMs(value: string | null): number | undefined {
  const normalized = value?.trim()
  if (!normalized || !/^\d{1,12}(?:\.\d{1,6})?$/.test(normalized)) return undefined

  const delay = Math.ceil(Number(normalized) * 1_000)
  return Number.isSafeInteger(delay) ? delay + RESET_SAFETY_MARGIN_MS : undefined
}

function rateLimitCooldownMs(error: ZerionRateLimitError, now: number): number {
  const retryAfterDelay = retryAfterDelayMs(error.retryAfter, now)
  if (retryAfterDelay !== undefined) return retryAfterDelay

  return secondResetDelayMs(error.secondReset) ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
}

export function createZerionRequestScheduler<T>() {
  const inFlight = new Map<string, Promise<T>>()
  let queueTail: Promise<void> = Promise.resolve()
  let lastRequestStartedAt: number | undefined
  let rateLimitCooldownUntil = 0

  async function waitForRequestSlot(): Promise<void> {
    while (true) {
      const now = Date.now()
      const nextStartAt = Math.max(
        rateLimitCooldownUntil,
        lastRequestStartedAt === undefined
          ? now
          : lastRequestStartedAt + MIN_REQUEST_INTERVAL_MS,
      )
      const delay = nextStartAt - now
      if (delay <= 0) return
      await new Promise<void>((resolve) => setTimeout(resolve, delay))
    }
  }

  function schedule(key: string, request: () => Promise<T>): Promise<T> {
    const existing = inFlight.get(key)
    if (existing) return existing

    const scheduled = queueTail.then(async () => {
      await waitForRequestSlot()
      lastRequestStartedAt = Date.now()
      try {
        return await request()
      } catch (error) {
        if (error instanceof ZerionRateLimitError) {
          const failedAt = Date.now()
          rateLimitCooldownUntil = Math.max(
            rateLimitCooldownUntil,
            failedAt + rateLimitCooldownMs(error, failedAt),
          )
        }
        throw error
      }
    })
    queueTail = scheduled.then(() => undefined, () => undefined)
    inFlight.set(key, scheduled)
    const removeInFlight = () => {
      if (inFlight.get(key) === scheduled) inFlight.delete(key)
    }
    void scheduled.then(removeInFlight, removeInFlight)
    return scheduled
  }

  return { schedule }
}
