import { discoverManifestIcons, discoverPageIcons } from "./discovery"
import { createHash } from "node:crypto"
import { lookup } from "node:dns/promises"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { extname, join, resolve } from "node:path"

// 图标服务操作异常类。
export class FaviconError extends Error {
  // 携带 HTTP 状态码便于路由层转换。
  constructor(public status: number, message: string) {
    super(message)
    this.name = "FaviconError"
  }
}

// 检查是否为私有、回环或内网受限 IP。
export function isPrivateIp(ip: string): boolean {
  if (ip === "localhost" || ip === "::1" || ip === "::") return true
  let cleanIp = ip.trim().toLowerCase()
  if (cleanIp.startsWith("[") && cleanIp.endsWith("]")) {
    cleanIp = cleanIp.slice(1, -1)
  }
  if (cleanIp.startsWith("::ffff:")) cleanIp = cleanIp.slice(7)
  const parts = cleanIp.split(".").map(Number)
  if (parts.length === 4 && parts.every(p => !isNaN(p) && p >= 0 && p <= 255)) {
    const a = parts[0] ?? -1
    const b = parts[1] ?? -1
    const c = parts[2] ?? -1
    if (a === 0 || a === 127) return true
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
    if (a === 198 && b === 51 && c === 100) return true
    if (a === 203 && b === 0 && c === 113) return true
    if (a >= 224) return true
    return false
  }
  const norm = cleanIp.toLowerCase()
  if (norm === "::1" || norm === "::") return true
  if (norm.startsWith("fc") || norm.startsWith("fd")) return true
  if (norm.startsWith("fe8") || norm.startsWith("fe9") || norm.startsWith("fea") || norm.startsWith("feb")) return true
  if (norm.startsWith("2001:db8")) return true
  return false
}

// 校验目标地址并防范 SSRF 及 DNS 重绑定攻击，返回 URL 和已解析的安全 IP。
export async function assertSafeOutboundUrl(targetUrl: string): Promise<{ url: URL; resolvedIp: string }> {
  let url: URL
  try {
    url = new URL(targetUrl)
  } catch {
    throw new FaviconError(400, "目标地址格式无效")
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new FaviconError(400, "仅允许请求 http 或 https 协议")
  }
  if (isPrivateIp(url.hostname)) {
    throw new FaviconError(403, "禁止请求内网或回环地址")
  }

  let resolvedIp = ''
  try {
    const addresses = await lookup(url.hostname, { all: true })
    for (const addr of addresses) {
      if (isPrivateIp(addr.address)) {
        throw new FaviconError(403, "目标主机解析为受限私有 IP")
      }
    }
    // 取第一个合法地址用于后续请求，防止 DNS 重绑定。
    resolvedIp = addresses[0]?.address ?? ''
  } catch (err: unknown) {
    if (err instanceof FaviconError) throw err
    throw new FaviconError(400, "无法解析目标主机地址")
  }
  return { url, resolvedIp }
}

// 识别二进制缓冲区的图标类型并防范恶意脚本。
export function detectIconFormat(buffer: Buffer): { ext: string; mime: string } {
  if (buffer.length < 4) {
    throw new FaviconError(400, "无效的图标文件内容")
  }

  // 1. JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" }
  }

  // 2. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" }
  }

  // 3. GIF: GIF87a 或 GIF89a
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) {
    return { ext: "gif", mime: "image/gif" }
  }

  // 4. WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { ext: "webp", mime: "image/webp" }
  }

  // 5. ICO: 00 00 01 00
  if (buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00) {
    return { ext: "ico", mime: "image/x-icon" }
  }

  // 6. SVG: 检查 XML/<svg 标签与防范 XSS
  const textHead = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf-8").trim().toLowerCase()
  if (textHead.includes("<svg") || (textHead.startsWith("<?xml") && textHead.includes("<svg"))) {
    const fullText = buffer.toString("utf-8").toLowerCase()
    if (
      fullText.includes("<script") ||
      fullText.includes("javascript:") ||
      fullText.includes("<foreignobject") ||
      /on[a-z]+\s*=/i.test(fullText)
    ) {
      throw new FaviconError(400, "SVG 图标包含不安全的脚本或事件代码，已被系统拦截")
    }
    return { ext: "svg", mime: "image/svg+xml" }
  }

  throw new FaviconError(400, "仅支持合法的 ICO、PNG、SVG、WebP、JPG 与 GIF 图标")
}

// 创建受控 Favicon 探测与缓存服务。
export function createFaviconService(dataDir: string, validateUrl = assertSafeOutboundUrl) {
  const iconsDir = resolve(dataDir, "icons")
  if (!existsSync(iconsDir)) mkdirSync(iconsDir, { recursive: true })
  const iconExtensions = new Set([".png", ".ico", ".svg", ".webp", ".jpg", ".jpeg", ".gif"])
  const inFlight = new Map<string, Promise<{ iconUrl: string; candidateUrls?: string[]; svgUrl?: string }>>()
  const remoteInFlight = new Map<string, Promise<{ buffer: Buffer; contentType: string; filename: string } | null>>()
  const cachedIndex = new Map<string, string>()
  const failedAt = new Map<string, number>()

  // 严格校验缓存图标文件名，阻断目录或路径穿越字符。
  function isSafeIconFilename(name: string): boolean {
    return /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(name)
  }

  // 根据扩展名推导标准图片响应 MIME 类型。
  function resolveIconMime(filename: string): string {
    const ext = extname(filename).toLowerCase()
    if (ext === ".ico") return "image/x-icon"
    if (ext === ".svg") return "image/svg+xml"
    if (ext === ".webp") return "image/webp"
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg"
    if (ext === ".gif") return "image/gif"
    return "image/png"
  }

  // 查找站点地址最近写入的缓存，优先读取内存索引减少磁盘扫描。
  function findCachedIcon(domainHash: string): string {
    const indexed = cachedIndex.get(domainHash)
    if (indexed && existsSync(join(iconsDir, indexed))) return indexed
    const names = readdirSync(iconsDir).filter((name) => {
      const ext = extname(name).toLowerCase()
      return iconExtensions.has(ext) && (name.startsWith(domainHash + "-") || name.startsWith(domainHash + "."))
    })
    names.sort((a, b) => statSync(join(iconsDir, b)).mtimeMs - statSync(join(iconsDir, a)).mtimeMs)
    const latest = names[0] ?? ""
    if (latest) cachedIndex.set(domainHash, latest)
    return latest
  }

  // 以站点地址和内容双哈希写入不可变文件，刷新后获得新地址且旧书签仍可访问。
  function saveFetchedIcon(domainHash: string, buffer: Buffer): string {
    const { ext } = detectIconFormat(buffer)
    const contentHash = createHash("sha256").update(buffer).digest("hex").slice(0, 12)
    const filename = `${domainHash}-${contentHash}.${ext}`
    const filePath = join(iconsDir, filename)
    if (!existsSync(filePath)) writeFileSync(filePath, buffer)
    cachedIndex.set(domainHash, filename)
    return filename
  }

  // 安全请求远程资源并限制体积、重定向与超时时间。
  async function fetchWithSafeLimits(targetUrl: string, maxRedirects = 3, timeoutMs = 5000): Promise<{ buffer: Buffer, contentType: string, finalUrl: string }> {
    let currentUrl = targetUrl
    let redirects = 0

    while (redirects <= maxRedirects) {
      const { url, resolvedIp } = await validateUrl(currentUrl)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      try {
        // 对 HTTP 协议使用物理 IP 并注入 Host 头防 DNS 重绑定；HTTPS 保持域名以通过 TLS SNI 证书校验。
        const fetchUrl = new URL(url.toString())
        if (resolvedIp && fetchUrl.protocol === "http:") {
          fetchUrl.hostname = resolvedIp.includes(':') ? `[${resolvedIp}]` : resolvedIp
        }
        const res = await fetch(fetchUrl.toString(), {
          signal: controller.signal,
          redirect: "manual",
          headers: {
            "Host": url.host,
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "accept": "image/*,text/html;q=0.9,*/*;q=0.8",
          },
        })

        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get("location")
          if (!location) throw new FaviconError(400, "重定向响应缺少 Location")
          currentUrl = new URL(location, currentUrl).toString()
          redirects++
          continue
        }

        if (!res.ok) throw new FaviconError(res.status, "抓取目标返回失败状态")

        const contentType = res.headers.get("content-type") ?? "application/octet-stream"
        const isHtml = contentType.includes("text/html")
        const maxBytes = isHtml ? 2 * 1024 * 1024 : 512 * 1024

        const lengthHeader = res.headers.get("content-length")
        if (lengthHeader && Number(lengthHeader) > maxBytes) {
          throw new FaviconError(400, isHtml ? "HTML体积超出 2MB 限制" : "响应体积超出 512KB 限制")
        }

        const arrayBuffer = await res.arrayBuffer()
        if (arrayBuffer.byteLength > maxBytes) {
          throw new FaviconError(400, isHtml ? "HTML体积超出 2MB 限制" : "响应体积超出 512KB 限制")
        }

        return {
          buffer: Buffer.from(arrayBuffer),
          contentType,
          finalUrl: currentUrl,
        }
      } finally {
        clearTimeout(timer)
      }
    }

    throw new FaviconError(400, "重定向次数过多")
  }

  // 并发探测一组候选，首个通过格式校验的图片立即返回。
  function fetchFirstIcon(candidates: string[], timeoutMs: number): Promise<Buffer | null> {
    if (candidates.length === 0) return Promise.resolve(null)
    return new Promise((resolveFirst) => {
      let pending = candidates.length
      let settled = false
      for (const candidate of candidates) {
        void fetchWithSafeLimits(candidate, 2, timeoutMs).then(({ buffer }) => {
          detectIconFormat(buffer)
          if (!settled) {
            settled = true
            resolveFirst(buffer)
          }
        }).catch(() => {
          // 单个候选失败不影响同批其他来源。
        }).finally(() => {
          pending--
          if (!pending && !settled) resolveFirst(null)
        })
      }
    })
  }

  // 探测站点声明、常见根路径与公共镜像，并将结果持久化到本地。
  async function performFetch(safeUrl: URL, domainHash: string, forceRefresh: boolean) {
    const domain = safeUrl.href
    const cached = findCachedIcon(domainHash)
    if (cached && !forceRefresh) return { iconUrl: "/api/v1/icons/" + cached }
    if (!forceRefresh && Date.now() - (failedAt.get(domain) ?? 0) < 5 * 60_000) {
      return { iconUrl: cached ? "/api/v1/icons/" + cached : "" }
    }

    const directCandidates: string[] = []
    let pageUrl = safeUrl
    try {
      const pageResult = await fetchWithSafeLimits(safeUrl.toString(), 2, 2200)
      pageUrl = new URL(pageResult.finalUrl)
      if (pageResult.contentType.includes("text/html")) {
        const discovered = discoverPageIcons(pageResult.buffer.toString("utf-8"), pageResult.finalUrl)
        directCandidates.push(...discovered.icons)
        const manifests = await Promise.all(discovered.manifests.map(async (url) => {
          try {
            const result = await fetchWithSafeLimits(url, 2, 2200)
            return discoverManifestIcons(result.buffer.toString("utf-8"), result.finalUrl)
          } catch {
            return []
          }
        }))
        directCandidates.push(...manifests.flat())
      }
    } catch {
      // 页面本身不可达时继续尝试标准路径和公共镜像。
    }
    for (const path of ["/favicon.ico", "/favicon.svg", "/favicon.png", "/apple-touch-icon.png"]) {
      directCandidates.push(new URL(path, pageUrl.origin).toString())
      directCandidates.push(new URL(`.${path}`, pageUrl).toString())
    }

    const hostname = safeUrl.hostname.toLowerCase()
    const publicCandidates = [
      `https://favicon.im/${hostname}?larger=true`,
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=128`,
      `https://icon.horse/icon/${hostname}`,
      `https://unavatar.io/${hostname}`,
    ]
    if (hostname.startsWith("www.")) publicCandidates.push(`https://favicon.im/${hostname.slice(4)}?larger=true`)
    const candidateUrls = [...new Set([...directCandidates, ...publicCandidates])]

    const directBuffer = await fetchFirstIcon([...new Set(directCandidates)].slice(0, 24), 2200)
    const fallbackBuffer = directBuffer ?? await fetchFirstIcon(publicCandidates, 3000)
    if (fallbackBuffer) {
      failedAt.delete(domain)
      const filename = saveFetchedIcon(domainHash, fallbackBuffer)
      return { iconUrl: "/api/v1/icons/" + filename, candidateUrls }
    }

    failedAt.set(domain, Date.now())
    const svgUrl = candidateUrls.find(url => /\.svg(?:$|\?)/i.test(url))
    return { iconUrl: cached ? "/api/v1/icons/" + cached : "", candidateUrls, svgUrl }
  }

  return {
    // 读取本地缓存的图标文件。
    getIcon(filename: string): { buffer: Buffer, contentType: string } | null {
      // 严防路径穿越与目录读取。
      if (!isSafeIconFilename(filename)) return null
      const filePath = join(iconsDir, filename)
      if (!existsSync(filePath)) return null

      return { buffer: readFileSync(filePath), contentType: resolveIconMime(filename) }
    },

    // 按需抓取外链图标并落盘本地缓存，命中时直接返回磁盘文件。
    async getOrCacheRemoteIcon(targetUrl: string): Promise<{ buffer: Buffer; contentType: string; filename: string } | null> {
      const { url: safeUrl } = await validateUrl(targetUrl)
      safeUrl.hash = ""
      const normalized = safeUrl.href
      const urlHash = "ext-" + createHash("sha256").update(normalized).digest("hex").slice(0, 16)
      const cached = findCachedIcon(urlHash)
      if (cached) {
        const icon = this.getIcon(cached)
        if (icon) return { ...icon, filename: cached }
      }
      const running = remoteInFlight.get(normalized)
      if (running) return running
      const task = (async () => {
        try {
          const { buffer } = await fetchWithSafeLimits(normalized, 3, 5000)
          const { mime } = detectIconFormat(buffer)
          const filename = saveFetchedIcon(urlHash, buffer)
          return { buffer, contentType: mime, filename }
        } catch {
          return null
        }
      })()
      remoteInFlight.set(normalized, task)
      try {
        return await task
      } finally {
        if (remoteInFlight.get(normalized) === task) remoteInFlight.delete(normalized)
      }
    },

    // 保存客户端上传的图标文件。
    async saveUpload(file: Blob): Promise<{ iconUrl: string }> {
      if (!file || file.size === 0) throw new FaviconError(400, "请选择要上传的图标文件")
      if (file.size > 512 * 1024) throw new FaviconError(400, "图标文件体积不能超过 512KB")

      const buffer = Buffer.from(await file.arrayBuffer())
      const { ext } = detectIconFormat(buffer)
      const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16)
      const filename = hash + "." + ext
      writeFileSync(join(iconsDir, filename), buffer)
      return { iconUrl: "/api/v1/icons/" + filename }
    },

    // 探测站点图标或返回已有缓存，同地址并发请求复用同一任务。
    async fetchAndCache(siteUrl: string, forceRefresh = false): Promise<{ iconUrl: string; candidateUrls?: string[]; svgUrl?: string }> {
      const { url: safeUrl } = await validateUrl(siteUrl)
      safeUrl.hash = ""
      const domain = safeUrl.href
      const domainHash = createHash("sha256").update(domain).digest("hex").slice(0, 16)
      if (!forceRefresh) {
        const running = inFlight.get(domain)
        if (running) return running
      }
      const task = performFetch(safeUrl, domainHash, forceRefresh)
      if (!forceRefresh) inFlight.set(domain, task)
      try {
        return await task
      } finally {
        if (inFlight.get(domain) === task) inFlight.delete(domain)
      }
    },
  }
}
