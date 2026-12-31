import type { ParsedManifest } from '@/types'
import { openDB } from 'idb'

const DB_NAME = 'hoyo-files-cache'
const DB_VERSION = 2
const STORE_NAME = 'manifests'
const META_STORE = 'manifest-metadata'
const MAX_SIZE = 500 * 1024 * 1024 // 500MB

interface ManifestRecord {
  key: string
  data: ParsedManifest
  size: number
  timestamp: number
}

type Metadata = Omit<ManifestRecord, 'data'>
interface CacheDB {
  'manifests': { key: string, value: ManifestRecord }
  'manifest-metadata': { key: string, value: Metadata }
}

let dbPromise: ReturnType<typeof openDB<CacheDB>> | null = null

function getDB() {
  if (!dbPromise) {
    dbPromise = openDB<CacheDB>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' })
        }
        if (!db.objectStoreNames.contains(META_STORE))
          db.createObjectStore(META_STORE, { keyPath: 'key' })
        if (oldVersion === 1)
          void tx.objectStore(STORE_NAME).clear()
      },
    }).catch((error) => {
      dbPromise = null
      throw error
    })
  }
  return dbPromise
}

export async function getManifest(key: string): Promise<ParsedManifest | null> {
  try {
    const db = await getDB()
    const record = await db.get(STORE_NAME, key)
    return record?.data ?? null
  }
  catch {
    return null
  }
}

export async function setManifest(key: string, data: ParsedManifest, size: number): Promise<void> {
  if (size > MAX_SIZE)
    return
  try {
    const db = await getDB()
    const tx = db.transaction([STORE_NAME, META_STORE], 'readwrite')
    const manifests = tx.objectStore(STORE_NAME)
    const metadata = tx.objectStore(META_STORE)
    const all = (await metadata.getAll()).filter(record => record.key !== key).sort((a, b) => a.timestamp - b.timestamp)
    let total = all.reduce((sum, record) => sum + record.size, 0)
    for (const record of all) {
      if (total + size <= MAX_SIZE)
        break
      await manifests.delete(record.key)
      await metadata.delete(record.key)
      total -= record.size
    }
    const record: Metadata = { key, size, timestamp: Date.now() }
    await manifests.put({ ...record, data })
    await metadata.put(record)
    await tx.done
  }
  catch { }
}

export interface CacheStats {
  available: true
  totalSize: number
  count: number
}

export interface CacheUnavailable {
  available: false
}

export async function getCacheStats(): Promise<CacheStats | CacheUnavailable> {
  try {
    const db = await getDB()
    const all = await db.getAll(META_STORE)
    return {
      available: true,
      totalSize: all.reduce((s, r) => s + r.size, 0),
      count: all.length,
    }
  }
  catch {
    return { available: false }
  }
}

export async function clearCache(): Promise<void> {
  const db = await getDB()
  const tx = db.transaction([STORE_NAME, META_STORE], 'readwrite')
  await tx.objectStore(STORE_NAME).clear()
  await tx.objectStore(META_STORE).clear()
  await tx.done
}
