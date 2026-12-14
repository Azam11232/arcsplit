import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecipientsStep } from './RecipientsStep'
import type { Recipient } from '@/utils/arcsplit'

vi.mock('wagmi', () => ({
  useAccount: () => ({
    address: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    chainId: 5042,
  }),
}))

const recipients = [
  { id: 'alice', address: '0x1111111111111111111111111111111111111111', amountRaw: 1_000_000n },
  { id: 'bob', address: '0x2222222222222222222222222222222222222222', amountRaw: 1_000_000n },
]

function renderRecipients(
  amountRaw = 2_000_000n,
  currentRecipients = recipients,
) {
  const onChange = vi.fn<(recipients: Recipient[]) => void>()
  const onNext = vi.fn()
  function ControlledRecipients() {
    const [current, setCurrent] = useState(currentRecipients)
    return (
      <RecipientsStep
        amountRaw={amountRaw}
        recipients={current}
        onChange={(next) => {
          onChange(next)
          setCurrent(next)
        }}
        onNext={onNext}
        onBack={vi.fn()}
      />
    )
  }
  const view = render(<ControlledRecipients />)
  return { ...view, onChange, onNext }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(HTMLElement.prototype, 'animate')
})


describe('manual-only recipient allocation', () => {
  it('shows exact USDC amount inputs and no percentage mode controls', () => {
    renderRecipients()

    expect(screen.getByRole('textbox', { name: 'Recipient 1 USDC amount' })).toBeTruthy()
    expect(screen.queryByText('Percentage')).toBeNull()
    expect(screen.queryByLabelText('Distribution mode')).toBeNull()
    expect(screen.getByRole('button', { name: /review split/i }).hasAttribute('disabled')).toBe(false)
  })

  it('updates allocation immediately and disables review while under-allocated', () => {
    renderRecipients()

    fireEvent.change(screen.getByRole('textbox', { name: 'Recipient 2 USDC amount' }), {
      target: { value: '0.75' },
    })

    expect(screen.getByText('0.25 USDC remaining')).toBeTruthy()
    expect(screen.getByRole('button', { name: /review split/i }).hasAttribute('disabled')).toBe(true)
  })

  it('reports over-allocation live and prevents review', () => {
    renderRecipients()

    fireEvent.change(screen.getByRole('textbox', { name: 'Recipient 2 USDC amount' }), {
      target: { value: '1.250001' },
    })

    expect(screen.getByRole('alert').textContent).toContain('Over-allocation by 0.250001 USDC')
    expect(screen.getByRole('button', { name: /review split/i }).hasAttribute('disabled')).toBe(true)
  })

  it('adds and removes recipients while preserving manual amount data', async () => {
    const { onChange } = renderRecipients()

    fireEvent.click(screen.getByRole('button', { name: 'Add Recipient' }))
    const added = onChange.mock.calls[onChange.mock.calls.length - 1]?.[0]
    expect(added).toHaveLength(3)
    expect(added[2]).toMatchObject({ address: '', amountRaw: 0n })

    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 3' }))
    await waitFor(() => {
      expect(onChange.mock.calls[onChange.mock.calls.length - 1]?.[0]).toHaveLength(2)
    })
  })

  it('keeps a recipient row mounted until the exit animation finishes', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    let resolveFinished!: () => void
    const animate = vi.fn(() => ({
      finished: new Promise<void>((resolve) => {
        resolveFinished = resolve
      }),
    }))
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    const { onChange } = renderRecipients()

    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 1' }))

    expect(screen.getByRole('textbox', { name: 'Recipient 1 address' })).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()
    expect(animate).toHaveBeenCalledTimes(1)

    resolveFinished()

    await waitFor(() => {
      expect(screen.queryByDisplayValue(recipients[0].address)).toBeNull()
    })
    expect(onChange.mock.calls[onChange.mock.calls.length - 1]?.[0]).toHaveLength(1)
  })

  it('allows only one of two recipients to begin removal concurrently', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    let resolveFinished!: () => void
    const animate = vi.fn(() => ({
      finished: new Promise<void>((resolve) => {
        resolveFinished = resolve
      }),
    }))
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    const { onChange } = renderRecipients()

    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 1' }))

    expect(screen.getByRole('button', { name: 'Remove recipient 1' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Remove recipient 2' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 2' }))

    expect(animate).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByDisplayValue(recipients[0].address)).toBeTruthy()
    expect(screen.queryByDisplayValue(recipients[1].address)).toBeTruthy()

    resolveFinished()

    await waitFor(() => {
      expect(screen.queryByDisplayValue(recipients[0].address)).toBeNull()
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0]?.[0]).toEqual([recipients[1]])
    expect(screen.queryByDisplayValue(recipients[1].address)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /remove recipient/i })).toBeNull()
  })

  it('removes immediately for reduced motion and handles cancelled exits safely', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    const animate = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    const reducedMotionView = renderRecipients()

    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 1' }))

    await waitFor(() => {
      expect(screen.queryByDisplayValue(recipients[0].address)).toBeNull()
    })
    expect(animate).not.toHaveBeenCalled()
    reducedMotionView.unmount()

    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: vi.fn(() => ({
        finished: Promise.reject(new DOMException('The user aborted a request.', 'AbortError')),
      })),
    })
    renderRecipients()

    fireEvent.click(screen.getByRole('button', { name: 'Remove recipient 1' }))

    await waitFor(() => {
      expect(screen.queryByDisplayValue(recipients[0].address)).toBeNull()
    })
  })

  it.each([
    ['0.1', 100_000n],
    ['0.11', 110_000n],
    ['1.20', 1_200_000n],
    ['0.000001', 1n],
    ['10.50', 10_500_000n],
    ['100', 100_000_000n],
  ])('preserves %s as typed and stores the exact base-unit amount', (value, expectedRaw) => {
    const { onChange } = renderRecipients(200_000_000n)
    const input = screen.getByRole('textbox', { name: 'Recipient 1 USDC amount' }) as HTMLInputElement

    fireEvent.change(input, { target: { value } })

    expect(input.value).toBe(value)
    const calls = onChange.mock.calls
    expect(calls[calls.length - 1]?.[0][0]?.amountRaw).toBe(expectedRaw)
  })

  it('keeps invalid precision visible and blocks Review', () => {
    renderRecipients()
    const input = screen.getByRole('textbox', { name: 'Recipient 1 USDC amount' }) as HTMLInputElement

    fireEvent.change(input, { target: { value: '0.0000001' } })

    expect(input.value).toBe('0.0000001')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toContain('up to 6 decimal places')
    expect(screen.getByRole('button', { name: /review split/i }).hasAttribute('disabled')).toBe(true)
  })

  it('blocks the connected wallet as a recipient', () => {
    renderRecipients()

    fireEvent.change(screen.getByRole('textbox', { name: 'Recipient 1 address' }), {
      target: { value: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    })

    fireEvent.click(screen.getByRole('button', { name: /review split/i }))

    expect(screen.getByRole('alert').textContent).toContain(
      'You cannot send USDC to your connected wallet.',
    )
    expect(screen.getByRole('button', { name: /review split/i }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save recipient 1' })).toBeNull()
  })
})
