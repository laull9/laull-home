import { DEFAULT_THEME, scopedCss, type HomeSettings, type WallpaperItem } from '@laull-home/shared'
import { COLOR_PRESETS, normalizeThemeId, resolveThemeTokens, THEME_PRESETS } from '../utils/themePresets'
import { getCachedWallpapers } from '../utils/localCache'
import { getMemoryCachedMediaUrl, resolveCachedMediaUrl } from '../utils/mediaCache'

// 安全构造 CSS url() 值，避免壁纸地址中的括号或引号破坏背景渲染。
function toCssUrl(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '')
  return `url("${escaped}")`
}

// 根据填充模式解析对应的 CSS 背景图样式对象。
function resolveFitModeStyles(mode?: string | null) {
  switch (mode) {
    case 'contain':
      return {
        backgroundSize: 'contain',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat',
      }
    case 'fill':
      return {
        backgroundSize: '100% 100%',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat',
      }
    case 'center':
      return {
        backgroundSize: 'auto',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat',
      }
    case 'tile':
      return {
        backgroundSize: 'auto',
        backgroundPosition: 'top left',
        backgroundRepeat: 'repeat',
      }
    case 'cover':
    default:
      return {
        backgroundSize: 'cover',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat',
      }
  }
}

// 客户端主题、系统明暗偏好及自定义 CSS 覆盖管理。
export function useTheme() {
  const settings = useState<HomeSettings | null>("theme:settings", () => null)
  const isDark = useState<boolean>("theme:isDark", () => false)
  // 壁纸本地持久化缓存解析结果（原地址 -> 本地 ObjectURL）。
  const resolvedWallpapers = useState<Record<string, string>>("theme:resolved-wallpapers", () => ({}))
  const wallpaperSeq = useState<number>("theme:wallpaper-seq", () => 0)

  // 异步从 IndexedDB 或受控缓存代理加载壁纸二进制并驻留 ObjectURL。
  function ensureWallpaperCached(rawUrl?: string) {
    if (import.meta.server || !rawUrl) return
    const memHit = getMemoryCachedMediaUrl(rawUrl)
    if (memHit) {
      resolvedWallpapers.value[rawUrl] = memHit
      return
    }
    const seq = ++wallpaperSeq.value
    void resolveCachedMediaUrl(rawUrl, 'wallpaper').then((resolved) => {
      if (seq === wallpaperSeq.value && resolved) {
        resolvedWallpapers.value[rawUrl] = resolved
      }
    })
  }

  // 注入或更新用户自定义 CSS 样式标签。
  function applyCustomCss(cssText?: string) {
    if (import.meta.server) return
    let styleEl = document.getElementById("lh-custom-css")
    if (!styleEl) {
      styleEl = document.createElement("style")
      styleEl.id = "lh-custom-css"
      document.head.appendChild(styleEl)
    }
    try { styleEl.textContent = scopedCss(cssText ?? '', '.app-root') }
    catch { styleEl.textContent = '' }
  }

  // 计算当前应用的背景样式。
  const backgroundStyle = computed(() => {
    const s = settings.value
    if (!s) return {}
    if (s.wallpaperType === "color" && s.wallpaperValue) {
      return { backgroundColor: s.wallpaperValue }
    }
    if (s.wallpaperType === "gradient" && s.wallpaperValue) {
      return { backgroundImage: s.wallpaperValue }
    }
    if ((s.wallpaperType === "url" || s.wallpaperType === "pool") && s.wallpaperValue) {
      const stateWallpapers = useState<WallpaperItem[]>('wallpapers:list').value
      const wallpaperList = stateWallpapers?.length ? stateWallpapers : (getCachedWallpapers<WallpaperItem[]>() ?? [])
      const matched = wallpaperList.find(w => w.url === s.wallpaperValue)
      const effectiveMode = matched?.fitMode || s.wallpaperFitMode || 'cover'
      const effectiveUrl = resolvedWallpapers.value[s.wallpaperValue] || getMemoryCachedMediaUrl(s.wallpaperValue) || s.wallpaperValue
      return {
        backgroundImage: toCssUrl(effectiveUrl),
        ...resolveFitModeStyles(effectiveMode),
      }
    }
    return {}
  })

  // 解析并应用当前外观与预设变量到文档根节点。
  function applyTheme(s: HomeSettings) {
    settings.value = s
    if (import.meta.server) return
    if ((s.wallpaperType === 'url' || s.wallpaperType === 'pool') && s.wallpaperValue) {
      ensureWallpaperCached(s.wallpaperValue)
    }

    const appearance = s.appearance ?? "system"
    let dark = false
    if (appearance === "dark") {
      dark = true
    } else if (appearance === "light") {
      dark = false
    } else {
      dark = window.matchMedia("(prefers-color-scheme: dark)").matches
    }
    isDark.value = dark

    const root = document.documentElement
    if (dark) {
      root.classList.add("dark")
    } else {
      root.classList.remove("dark")
    }

    const styleId = normalizeThemeId(s.themeId)
    root.dataset.theme = styleId

    const config = s.themeConfig ?? DEFAULT_THEME
    const activeTokens = resolveThemeTokens(s, dark)
    root.style.colorScheme = dark ? 'dark' : 'light'
    root.style.setProperty('--lh-seed', config.seed)
    root.style.setProperty('--lh-surface-solid', activeTokens['--lh-surface']!)
    root.style.setProperty('--lh-surface-opacity', config.opacity + '%')
    root.style.setProperty('--lh-grid-gap', config.gap + 'px')
    root.style.setProperty('--lh-wallpaper-dim', String(config.wallpaperDim / 100))
    root.style.setProperty('--lh-wallpaper-blur', config.wallpaperBlur + 'px')
    for (const [key, val] of Object.entries(activeTokens)) {
      root.style.setProperty(key, val)
    }

    applyCustomCss(s.customCss)
  }

  // 监听操作系统明暗模式变化，在跟随系统模式下自动重新应用主题。
  function setupSystemThemeListener() {
    if (import.meta.server) return
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)")
    const handler = (e: MediaQueryListEvent) => {
      if (settings.value && (!settings.value.appearance || settings.value.appearance === "system")) {
        isDark.value = e.matches
        applyTheme(settings.value)
      }
    }
    mediaQuery.addEventListener("change", handler)
    return () => mediaQuery.removeEventListener("change", handler)
  }

  return {
    settings,
    isDark,
    backgroundStyle,
    applyTheme,
    setupSystemThemeListener,
    applyCustomCss,
    THEME_PRESETS,
    COLOR_PRESETS,
    normalizeThemeId,
  }
}
