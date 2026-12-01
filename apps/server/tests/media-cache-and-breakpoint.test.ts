import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBreakpoint } from '@laull-home/shared'
import { createApp } from '../src/app'
import { loadConfig } from '../src/config'
import { openDatabase, type AppDatabase } from '../src/db'
import { createUser } from '../src/modules/auth/service'
import { createFaviconService } from '../src/modules/favicon/service'
import { createWallpaperStorage } from '../src/modules/wallpapers/storage'

// 跟踪测试创建的数据库与临时目录，确保测试间完全隔离。
const databases: AppDatabase[] = []
const tempDirs: string[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// 构造隔离的应用测试上下文。
async function createFixture() {
  const db = openDatabase(':memory:')
  databases.push(db)
  const dataDir = mkdtempSync(join(tmpdir(), 'lh-media-cache-test-'))
  tempDirs.push(dataDir)
  await createUser(db, 'owner', 'test-password-123')
  const app = createApp(db, { ...loadConfig({}), dataDir }).compile()

  // 发起完整路由请求。
  async function request(path: string, method = 'GET', body?: unknown, cookie = '', extraHeaders: Record<string, string> = {}) {
    const isFormData = body instanceof FormData
    return app.handle(new Request('http://localhost/api/v1' + path, {
      method,
      headers: {
        origin: 'http://localhost:3000',
        ...(cookie ? { cookie } : {}),
        ...(!isFormData && body ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: isFormData ? body : body ? JSON.stringify(body) : undefined,
    }))
  }

  const login = await request('/auth/login', 'POST', { username: 'owner', password: 'test-password-123' })
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  return { app, request, cookie, dataDir }
}

describe('图标与壁纸本地缓存、ETag 协商及安全边界', () => {
  test('图标服务与壁纸存储支持外链安全落盘，二次命中零外网请求并拦截异常文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lh-remote-cache-'))
    tempDirs.push(dir)
    const originalFetch = globalThis.fetch
    let iconFetchCount = 0
    let wallpaperFetchCount = 0
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
    // 注入确定性解析器，测试不发起真实 DNS。
    const stubValidator = async (target: string) => ({ url: new URL(target), resolvedIp: '93.184.216.34' })
    const faviconService = createFaviconService(dir, stubValidator)
    const wallpaperStorage = createWallpaperStorage(dir, stubValidator)

    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('icon.png')) {
          iconFetchCount++
          return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
        }
        if (url.includes('evil.svg')) {
          return new Response('<svg><script>alert(1)</script></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
        }
        if (url.includes('bg.webp')) {
          wallpaperFetchCount++
          return new Response(webpBytes, { status: 200, headers: { 'content-type': 'image/webp' } })
        }
        return new Response('not found', { status: 404 })
      }) as typeof fetch

      // 1. 外链图标首次抓取落盘，二次命中直接走磁盘缓存。
      const iconFirst = await faviconService.getOrCacheRemoteIcon('https://cdn.example.com/icon.png')
      expect(iconFirst?.contentType).toBe('image/png')
      expect(iconFetchCount).toBe(1)
      const iconSecond = await faviconService.getOrCacheRemoteIcon('https://cdn.example.com/icon.png')
      expect(iconSecond?.filename).toBe(iconFirst?.filename)
      expect(iconFetchCount).toBe(1)

      // 2. 恶意脚本 SVG 图标必须拦截返回 null。
      expect(await faviconService.getOrCacheRemoteIcon('https://cdn.example.com/evil.svg')).toBeNull()

      // 3. 路径穿越或目录名在 getIcon 中必须返回 null 而非抛错。
      expect(faviconService.getIcon('..')).toBeNull()
      expect(faviconService.getIcon('../secret.png')).toBeNull()

      // 4. 外链壁纸首次抓取落盘，二次命中零外网请求。
      const wpFirst = await wallpaperStorage.getOrCacheRemoteImage('https://images.example.com/bg.webp')
      expect(wpFirst?.contentType).toBe('image/webp')
      expect(wallpaperFetchCount).toBe(1)
      const wpSecond = await wallpaperStorage.getOrCacheRemoteImage('https://images.example.com/bg.webp')
      expect(wpSecond?.cacheKey).toBe(wpFirst?.cacheKey)
      expect(wallpaperFetchCount).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('图标与壁纸接口支持 ETag 304 协商，受控代理端点要求登录鉴权且壁纸改外链会清理旧文件', async () => {
    const { request, cookie } = await createFixture()

    // 1. 未登录访问代理端点必须返回 401。
    expect((await request('/favicon/proxy?url=https://example.com/a.png')).status).toBe(401)
    expect((await request('/wallpapers/proxy?url=https://example.com/bg.jpg')).status).toBe(401)

    // 2. 路径穿越访问图标返回 404 而非 500。
    expect((await request('/icons/..')).status).toBe(404)

    // 3. 上传图标并验证 ETag + 304 协商缓存。
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const iconForm = new FormData()
    iconForm.append('file', new Blob([pngBytes], { type: 'image/png' }), 'logo.png')
    const iconUpload = await request('/favicon/upload', 'POST', iconForm, cookie)
    expect(iconUpload.status).toBe(200)
    const { iconUrl } = await iconUpload.json()
    const iconPath = iconUrl.replace('/api/v1', '')
    const iconRes = await request(iconPath, 'GET')
    expect(iconRes.status).toBe(200)
    const iconEtag = iconRes.headers.get('etag')
    expect(iconEtag).toBeTruthy()
    expect(iconRes.headers.get('cache-control')).toContain('immutable')
    expect((await request(iconPath, 'GET', undefined, '', { 'if-none-match': iconEtag! })).status).toBe(304)

    // 4. 上传壁纸、验证 ETag 304，修改为外链后旧本地文件被清理且 sourceType 切换为 url。
    const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
    const wpForm = new FormData()
    wpForm.append('file', new Blob([webpBytes], { type: 'image/webp' }), 'bg.webp')
    const wpUpload = await request('/wallpapers/upload', 'POST', wpForm, cookie)
    expect(wpUpload.status).toBe(200)
    const { wallpaper } = await wpUpload.json()
    const wpPath = wallpaper.url.replace('/api/v1', '')
    const wpRes = await request(wpPath, 'GET')
    expect(wpRes.status).toBe(200)
    const wpEtag = wpRes.headers.get('etag')
    expect(wpEtag).toBeTruthy()
    expect((await request(wpPath, 'GET', undefined, '', { 'if-none-match': wpEtag! })).status).toBe(304)

    const updateRes = await request(`/wallpapers/${wallpaper.id}`, 'PUT', {
      url: 'https://images.example.com/new-bg.jpg',
    }, cookie)
    expect(updateRes.status).toBe(200)
    const updated = (await updateRes.json()).wallpaper
    expect(updated.sourceType).toBe('url')
    expect((await request(wpPath, 'GET')).status).toBe(404)
  })

  test('Service Worker 正确缓存带查询参数的媒体与私有业务数据，并拒绝 no-store', () => {
    const swContent = readFileSync(join(__dirname, '../../web/public/sw.js'), 'utf-8')
    const mod: { exports: {
      getCachePolicy: (req: { method: string; url: string }) => string
      canStore: (res: { status: number; headers: Headers }, policy?: string) => boolean
    } } = { exports: { getCachePolicy: () => 'bypass', canStore: () => false } }
    new Function('module', 'exports', swContent)(mod, mod.exports)

    // 含 t= / v= 的图标与代理端点必须归类为 media，不能被误杀为 bypass。
    expect(mod.exports.getCachePolicy({ method: 'GET', url: 'https://example.com/api/v1/icons/a.png?t=123' })).toBe('media')
    expect(mod.exports.getCachePolicy({ method: 'GET', url: 'https://example.com/api/v1/favicon/proxy?url=https%3A%2F%2Fa.test%2Fi.png&v=1' })).toBe('media')
    expect(mod.exports.getCachePolicy({ method: 'GET', url: 'https://example.com/api/v1/wallpapers/proxy?url=https%3A%2F%2Fa.test%2Fb.jpg' })).toBe('media')

    // 私有普通空间数据与媒体响应可写入离线缓存，no-store 严格拒绝。
    expect(mod.exports.canStore({ status: 200, headers: new Headers({ 'cache-control': 'private, no-cache' }) }, 'data')).toBe(true)
    expect(mod.exports.canStore({ status: 200, headers: new Headers({ 'cache-control': 'private, max-age=31536000, immutable' }) }, 'media')).toBe(true)
    expect(mod.exports.canStore({ status: 200, headers: new Headers({ 'cache-control': 'no-store' }) }, 'data')).toBe(false)
    expect(mod.exports.canStore({ status: 200, headers: new Headers({ 'cache-control': 'private' }) }, 'asset')).toBe(false)
  })
})

describe('响应式断点迟滞防抖动回归验证', () => {
  test('在 1160/800/560 边界因滚动条出现导致宽度缩小 17px 时保持断点稳定不震荡', () => {
    // 初始 1164px 处于 desktop，滚动条出现缩水到 1147px 仍维持 desktop。
    const initial = resolveBreakpoint(1164)
    expect(initial).toBe('desktop')
    expect(resolveBreakpoint(1147, initial)).toBe('desktop')
    expect(resolveBreakpoint(1164, 'desktop')).toBe('desktop')
    // 真正缩窄跨过迟滞带（< 1132px）后才切换到 laptop。
    expect(resolveBreakpoint(1130, 'desktop')).toBe('laptop')
    // laptop 在 800/560 边界同样抗滚动条震荡。
    expect(resolveBreakpoint(783, 'laptop')).toBe('laptop')
    expect(resolveBreakpoint(770, 'laptop')).toBe('tablet')
    expect(resolveBreakpoint(543, 'tablet')).toBe('tablet')
    expect(resolveBreakpoint(530, 'tablet')).toBe('mobile')
    // 宽度放大越过标准阈值后正常恢复更大断点。
    expect(resolveBreakpoint(560, 'mobile')).toBe('tablet')
    expect(resolveBreakpoint(800, 'tablet')).toBe('laptop')
    expect(resolveBreakpoint(1160, 'laptop')).toBe('desktop')
    // 非法输入保留当前断点或回退 desktop。
    expect(resolveBreakpoint(0, 'tablet')).toBe('tablet')
    expect(resolveBreakpoint(NaN)).toBe('desktop')
  })
})
