export interface PendingSubmission {
  operationId: string
  text: string
}

type ReceiptAction<T> = { reserve: T } | { remove: string | undefined }

// Commit the receipt with strict durability before a request can reach the
// host. Chromium can lose a just-written localStorage draft when killed.
export async function submissionReceipt<T extends PendingSubmission>(key: IDBValidKey, action?: ReceiptAction<T>): Promise<T | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('writing-agent-creation-receipts', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('pending')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(Error('CREATE_RECEIPT_BLOCKED'))
  })
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction('pending', action ? 'readwrite' : 'readonly', { durability: 'strict' })
      const store = tx.objectStore('pending')
      const get = store.get(key)
      let previous: T | null = null
      let reason: string | undefined
      get.onsuccess = () => {
        previous = get.result ?? null
        if (action && 'remove' in action && action.remove === undefined) { store.delete(key); return }
        if (previous && (typeof previous.operationId !== 'string' || !previous.operationId || typeof previous.text !== 'string')) {
          reason = 'CREATE_RECEIPT_UNREADABLE'
          tx.abort()
        } else if (action && 'reserve' in action && !previous) store.add(action.reserve, key)
        else if (action && 'remove' in action && previous) {
          if (previous.operationId === action.remove) store.delete(key)
          else { reason = 'CREATE_RECEIPT_CHANGED'; tx.abort() }
        }
      }
      tx.oncomplete = () => resolve(previous)
      tx.onabort = () => reject(Error(reason ?? tx.error?.message ?? 'CREATE_RECEIPT_UNAVAILABLE'))
    })
  } finally { db.close() }
}
