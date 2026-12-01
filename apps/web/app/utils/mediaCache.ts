// 客户端媒体缓存分类，分别执行独立容量与条数配额。
export type MediaCacheKind = 'icon' | 'wallpaper'

// IndexedDB 媒体缓存单条持久化记录。
interface MediaRecord {
  // 规范化后的媒体源地址主键。
  url: string
  // 媒体分类。
  kind: MediaCacheKind
  // 真实图片二进制对象。
  blob: Blob
  // 二进制体积字节数。
  size: number
  // 最近一次命中时间（用于 LRU 淘汰）。
  accessedAt: number
}

// 缓存库配置常量。
const DB_NAME = 'laull-home-media-cache'
const DB_VERSION = 1
const STORE_NAME = 'media'

// 分类容量上限：图标最多 300 条或 20MB，壁纸最多 24 张或 120MB。
const LIMITS: Record<MediaCacheKind, { maxItems: number; maxBytes: number; maxEntryBytes: number }> = {
  icon: { maxItems: 300, maxBytes: 20 * 1024 * 1024, maxEntryBytes: 512 * 1024 },
  wallpaper: { maxItems: 24, maxBytes: 120 * 1024 * 1024, maxEntryBytes: 15 * 1024 * 1024 },
}

// 内存级 ObjectURL 复用表与并发请求去重池。
const objectUrlPool = new Map<string, string>()
const inFlightTasks = new Map<string, Promise<string>>()
const proxyFailedUrls = new Set<string>()
let dbPromise: Promise<IDBDatabase | null> | null = null

// 判断当前环境是否支持 IndexedDB 与 Blob ObjectURL。
function isMediaCacheSupported(): boolean {
  return typeof window !== 'undefined' && typeof indexedDB !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
}

// 规范化缓存主键，剔除手动刷新附加的无意义时间戳参数。
export function normalizeMediaKey(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return trimmed
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    const parsed = new URL(trimmed, base)
    parsed.hash = ''
    if (parsed.origin === base && (parsed.pathname.startsWith('/api/v1/icons/') || parsed.pathname.startsWith('/api/v1/wallpapers/image/'))) {
      parsed.searchParams.delete('t')
      parsed.searchParams.delete('_')
      return parsed.pathname + parsed.search
    }
    if (parsed.origin === base) return parsed.pathname + parsed.search
    return parsed.href
  } catch {
    return trimmed
  }
}

// 构造同源受控代理缓存地址，确保外链图标与壁纸可落盘服务端并被浏览器本地缓存。
export function buildMediaProxyUrl(rawUrl: string, kind: MediaCacheKind): string {
  const endpoint = kind === 'wallpaper' ? '/api/v1/wallpapers/proxy' : '/api/v1/favicon/proxy'
  return `${endpoint}?url=${encodeURIComponent(rawUrl)}`
}

// 判断地址是否为外部跨站 HTTP/HTTPS 资源。
function isExternalHttpUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  if (typeof window === 'undefined') return true
  try {
    return new URL(url).origin !== window.location.origin
  } catch {
    return false
  }
}

// 惰性打开 IndexedDB 媒体缓存库。
function openMediaDb(): Promise<IDBDatabase | null> {
  if (!isMediaCacheSupported()) return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'url' })
          store.createIndex('kind', 'kind', { unique: false })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

// 从 IndexedDB 读取单条媒体缓存并异步刷新最近访问时间。
async function readRecord(key: string): Promise<MediaRecord | null> {
  const db = await openMediaDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(key)
      req.onsuccess = () => {
        const record = req.result as MediaRecord | undefined
        if (!record?.blob || record.blob.size === 0) {
          resolve(null)
          return
        }
        resolve(record)
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

// 刷新缓存条目的最近访问时间戳。
async function touchRecord(record: MediaRecord): Promise<void> {
  const db = await openMediaDb()
  if (!db) return
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).put({ ...record, accessedAt: Date.now() })
  } catch { /* 忽略时间戳刷新异常 */ }
}

// 按分类执行 LRU 淘汰，确保本地存储不超配额。
async function trimBucket(db: IDBDatabase, kind: MediaCacheKind): Promise<void> {
  const limit = LIMITS[kind]
  const records = await new Promise<MediaRecord[]>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const index = tx.objectStore(STORE_NAME).index('kind')
      const req = index.getAll(kind)
      req.onsuccess = () => resolve((req.result as MediaRecord[]) ?? [])
      req.onerror = () => resolve([])
    } catch {
      resolve([])
    }
  })
  if (records.length === 0) return
  records.sort((a, b) => a.accessedAt - b.accessedAt)
  let totalBytes = records.reduce((sum, item) => sum + item.size, 0)
  let totalCount = records.length
  const staleKeys: string[] = []
  for (const item of records) {
    if (totalCount <= limit.maxItems && totalBytes <= limit.maxBytes) break
    staleKeys.push(item.url)
    totalCount--
    totalBytes -= item.size
  }
  if (staleKeys.length === 0) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const staleKey of staleKeys) store.delete(staleKey)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

// 将图片 Blob 写入 IndexedDB 并执行分类容量收敛。
async function writeRecord(key: string, kind: MediaCacheKind, blob: Blob): Promise<void> {
  if (!blob.size || blob.size > LIMITS[kind].maxEntryBytes) return
  const db = await openMediaDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put({
        url: key,
        kind,
        blob,
        size: blob.size,
        accessedAt: Date.now(),
      } satisfies MediaRecord)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
  await trimBucket(db, kind)
}

// 拉取单个图片二进制响应，校验类型非 HTML 错误页。
async function fetchImageBlob(url: string, sameOrigin: boolean, timeoutMs: number): Promise<Blob | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      credentials: sameOrigin ? 'include' : 'omit',
      referrerPolicy: sameOrigin ? 'same-origin' : 'no-referrer',
    })
    if (!res.ok) return null
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/html') || contentType.includes('application/json')) return null
    const blob = await res.blob()
    if (!blob.size || blob.type.includes('text/html')) return null
    return blob
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// 同步读取已驻留内存的本地 ObjectURL，用于消除组件重挂载闪烁。
export function getMemoryCachedMediaUrl(rawUrl: string): string {
  const key = normalizeMediaKey(rawUrl)
  if (!key) return ''
  return objectUrlPool.get(key) ?? ''
}

// 解析并加载图片为本地持久化缓存 ObjectURL，未命中时自动落盘。
export async function resolveCachedMediaUrl(rawUrl: string, kind: MediaCacheKind): Promise<string> {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:') || !isMediaCacheSupported()) return trimmed

  const key = normalizeMediaKey(trimmed)
  const memHit = objectUrlPool.get(key)
  if (memHit) return memHit

  const running = inFlightTasks.get(key)
  if (running) return running

  const task = (async () => {
    // 1. 优先命中 IndexedDB 真本地缓存，零网络请求秒级返回。
    const record = await readRecord(key)
    if (record) {
      const objectUrl = URL.createObjectURL(record.blob)
      objectUrlPool.set(key, objectUrl)
      void touchRecord(record)
      return objectUrl
    }

    // 2. 未命中时拉取图片并写入 IndexedDB；外链优先经同源受控缓存代理实现双层本地缓存。
    let blob: Blob | null = null
    const timeoutMs = kind === 'wallpaper' ? 12000 : 5000
    if (isExternalHttpUrl(trimmed)) {
      if (!proxyFailedUrls.has(key)) {
        blob = await fetchImageBlob(buildMediaProxyUrl(trimmed, kind), true, timeoutMs)
        if (!blob) proxyFailedUrls.add(key)
      }
      if (!blob) {
        blob = await fetchImageBlob(trimmed, false, timeoutMs)
      }
    } else {
      blob = await fetchImageBlob(trimmed, true, timeoutMs)
    }

    if (!blob) return trimmed
    await writeRecord(key, kind, blob)
    const objectUrl = URL.createObjectURL(blob)
    objectUrlPool.set(key, objectUrl)
    return objectUrl
  })()

  inFlightTasks.set(key, task)
  try {
    return await task
  } finally {
    if (inFlightTasks.get(key) === task) inFlightTasks.delete(key)
  }
}

// 在后台静默预缓存指定图标或壁纸，提升切换与轮换响应速度。
export function prefetchMedia(rawUrl: string, kind: MediaCacheKind): void {
  if (!rawUrl || !isMediaCacheSupported()) return
  void resolveCachedMediaUrl(rawUrl, kind).catch(() => {})
}

// 彻底清空客户端本地二进制媒体缓存并释放所有 ObjectURL（登出或切换账号时调用）。
export function clearMediaCache(): void {
  for (const url of objectUrlPool.values()) {
    try { URL.revokeObjectURL(url) } catch { /* 忽略释放异常 */ }
  }
  objectUrlPool.clear()
  inFlightTasks.clear()
  proxyFailedUrls.clear()
  if (!isMediaCacheSupported()) return
  void openMediaDb().then((db) => {
    if (!db) return
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).clear()
    } catch { /* 忽略清空异常 */ }
  })
}
