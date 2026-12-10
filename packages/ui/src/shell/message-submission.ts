import type { MessageOwner } from '../../../client-bridge/src/protocol.js'
import { draftKey } from './draft-storage.js'
import { submissionReceipt, type PendingSubmission } from './submission-receipts.js'

export interface PendingMessage {
  owner: MessageOwner
  record: PendingSubmission
}

type MessageDeliveryListener = (message: PendingMessage, draftError: string | null) => void
const deliveryListeners = new Set<MessageDeliveryListener>()

export function subscribeToMessageDelivery(listener: MessageDeliveryListener): () => void {
  deliveryListeners.add(listener)
  return () => { deliveryListeners.delete(listener) }
}

export function notifyMessageDelivered(message: PendingMessage, draftError: string | null): void {
  for (const listener of deliveryListeners) listener(message, draftError)
}

function messageReceiptKey(owner: MessageOwner): string[] {
  return [owner.workspaceId, owner.projectId, owner.sessionId]
}

export function messageDraftKey(owner: MessageOwner): string {
  return draftKey('composer', ...messageReceiptKey(owner))
}

export async function readPendingMessage(owner: MessageOwner): Promise<PendingMessage | null> {
  const record = await submissionReceipt<PendingSubmission>(messageReceiptKey(owner))
  return record ? { owner, record } : null
}

export async function reserveMessage(owner: MessageOwner, text: string): Promise<{ pending: PendingMessage; replay: boolean }> {
  const record = { operationId: crypto.randomUUID(), text }
  const previous = await submissionReceipt(messageReceiptKey(owner), { reserve: record })
  return { pending: { owner, record: previous ?? record }, replay: previous !== null }
}

export async function forgetMessage({ owner, record }: PendingMessage): Promise<void> {
  await submissionReceipt(messageReceiptKey(owner), { remove: record.operationId })
}

const REJECTED_BEFORE_SEND = new Set([
  'CHECKPOINT_FEEDBACK_TOO_LONG',
  'DRAFT_OWNER_CHANGED',
  'EMPTY_MESSAGE',
  'MESSAGE_TOO_LONG',
  'MODEL_CONFIGURATION_REQUIRED',
  'PROJECT_SELECTION_REQUIRED',
  'RUN_ALREADY_ACTIVE',
])

export function messageRejectedBeforeSend(error: unknown): boolean {
  if (typeof error === 'object' && error && 'code' in error && typeof error.code === 'string') {
    return REJECTED_BEFORE_SEND.has(error.code)
  }
  return error instanceof Error && REJECTED_BEFORE_SEND.has(error.message)
}
