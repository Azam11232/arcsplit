import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

export type ActionIconTone =
  | 'send'
  | 'save'
  | 'template'
  | 'history'
  | 'delete'
  | 'pending'

export function ActionIcon({
  icon: Icon,
  tone = 'send',
  label,
  size = 'default',
}: {
  icon: LucideIcon
  tone?: ActionIconTone
  label?: string
  size?: 'default' | 'small'
}) {
  return (
    <span
      className={`action-icon${tone === 'send' ? '' : ` action-icon--${tone}`}${size === 'small' ? ' !h-9 !w-9 !rounded-xl' : ''}`}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <Icon aria-hidden="true" />
    </span>
  )
}

export type TransactionStatus = 'submitted' | 'confirming' | 'confirmed' | 'reverted'

export function TransactionStatusPanel({
  status,
  title,
  description,
  icon,
}: {
  status: TransactionStatus
  title: string
  description: string
  icon: ReactNode
}) {
  return (
    <div
      className={`tx-status-panel tx-status-panel--${status} motion-notification`}
      role={status === 'reverted' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <span className="action-icon !h-9 !w-9 !rounded-xl" aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>{title}</p>
        <p className="mt-0.5 text-xs leading-relaxed" style={{ color: 'var(--muted)' }}>{description}</p>
      </div>
    </div>
  )
}
