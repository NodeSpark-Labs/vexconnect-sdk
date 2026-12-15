import QRCode from 'qrcode'
import { VexConnect, VexSession, VEXCONNECT_RELAY, type VexConnectOptions } from './core.js'
import { escapeHtml, safeAppLink, safeCssColor, sanitizeWallets } from './safe.js'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WalletEntry {
  id: string
  name: string
  iconUrl: string
  description?: string
  deepLinkScheme?: string
  /**
   * https:// base URL the wallet has verified via its own App Links/Universal
   * Links config (assetlinks.json / apple-app-site-association). When set,
   * the pairing URI is wrapped as `${universalLink}?uri=<encoded uri>` so
   * tapping it opens the wallet directly, or falls back to a normal webpage
   * if the app isn't installed. Dynamic per-wallet — same model as
   * WalletConnect's wallet registry, no domain is hardcoded by the SDK.
   */
  universalLink?: string
  playStoreUrl?: string
  appStoreUrl?: string
}

/** Wraps the raw pairing URI for a specific wallet's deep-link/QR target. */
function walletOpenUrl(wallet: WalletEntry, coreUri: string): string {
  const link = safeAppLink(wallet.universalLink)
  if (!link) return coreUri
  const sep = link.includes('?') ? '&' : '?'
  return `${link}${sep}uri=${encodeURIComponent(coreUri)}`
}

export interface VexConnectModalOptions {
  dappName: string
  dappUrl: string
  dappIcon?: string
  /**
   * Override wallet list. If omitted, fetched automatically from
   * the official VexConnect registry.
   */
  wallets?: WalletEntry[]
  theme?: 'light' | 'dark' | 'auto'
  accentColor?: string
  connectTimeoutMs?: number
  /** Protocol v2 settings, passed to VexConnect (see VexConnectOptions). */
  chainId?: string
  requireV2?: boolean
  rpcUrl?: string
  verifyAccountKey?: VexConnectOptions['verifyAccountKey']
}

export interface VexConnectResult {
  session: VexSession
  bridge: VexConnect
}

// ─── Default wallets ──────────────────────────────────────────────────────────

const VEXCONNECT_LOGO = `data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA1MTIgNTEyIiB3aWR0aD0iNTEyIiBoZWlnaHQ9IjUxMiI+CiAgPHJlY3Qgd2lkdGg9IjUxMiIgaGVpZ2h0PSI1MTIiIHJ4PSIxMTIiIGZpbGw9IiMwQjE2MjYiLz4KICA8ZyBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS13aWR0aD0iNDYiIGZpbGw9Im5vbmUiPgogICAgPGxpbmUgeDE9IjE1MCIgeTE9IjE0OCIgeDI9IjI1NiIgeTI9IjM2NCIgc3Ryb2tlPSIjMDI4NEM3Ii8+CiAgICA8bGluZSB4MT0iMzYyIiB5MT0iMTQ4IiB4Mj0iMjU2IiB5Mj0iMzY0IiBzdHJva2U9IiMzOEJERjgiLz4KICA8L2c+CiAgPGNpcmNsZSBjeD0iMTUwIiBjeT0iMTQ4IiByPSIzOCIgZmlsbD0iIzBCMTYyNiIgc3Ryb2tlPSIjMDI4NEM3IiBzdHJva2Utd2lkdGg9IjE4Ii8+CiAgPGNpcmNsZSBjeD0iMzYyIiBjeT0iMTQ4IiByPSIzOCIgZmlsbD0iIzBCMTYyNiIgc3Ryb2tlPSIjMzhCREY4IiBzdHJva2Utd2lkdGg9IjE4Ii8+CiAgPGNpcmNsZSBjeD0iMjU2IiBjeT0iMzY0IiByPSI0MCIgZmlsbD0iI0YyQjkwQyIvPgo8L3N2Zz4=`

// ─── Entry point ──────────────────────────────────────────────────────────────

/**
 * Opens the VexConnect wallet modal.
 *
 * @example
 * ```ts
 * const session = await openVexConnectModal({
 *   relayUrl: 'wss://connect.nodespark.org',
 *   dappName: 'My dApp',
 *   dappUrl: 'https://mydapp.vex',
 * })
 * console.log(session.account) // "myaccount"
 * ```
 */
/**
 * Derives the HTTP(S) registry URL from the relay WebSocket URL.
 * wss://connect.nodespark.org  →  https://connect.nodespark.org/registry
 * ws://localhost:8080          →  http://localhost:8080/registry
 */
const REGISTRY_URL = VEXCONNECT_RELAY
  .replace(/^wss:\/\//, 'https://')
  .replace(/^ws:\/\//, 'http://')
  .replace(/\/$/, '') + '/registry'

async function fetchWallets(): Promise<WalletEntry[]> {
  try {
    const res = await fetch(REGISTRY_URL, { cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const json = await res.json() as { wallets?: unknown }
    return sanitizeWallets(json.wallets)
  } catch {
    return []
  }
}

export function openVexConnectModal(opts: VexConnectModalOptions): Promise<VexConnectResult> {
  return new Promise((resolve, reject) => {
    const showModal = () => {
      if (opts.wallets !== undefined) {
        new VexConnectModal(opts, sanitizeWallets(opts.wallets), resolve, reject).mount()
        return
      }
      const modal = new VexConnectModal(opts, null, resolve, reject)
      modal.mount()
      fetchWallets().then((wallets) => modal.setWallets(wallets))
    }

    // Silently resume a previously-approved session (mirrors WalletConnect's
    // pairing persistence) - only falls through to the pairing modal if
    // there's nothing saved, or the wallet doesn't answer the resume ping.
    const resumed = VexConnect.tryResume(opts)
    if (!resumed) {
      showModal()
      return
    }
    resumed.connect().then(
      (session) => resolve({ session, bridge: resumed }),
      showModal,
    )
  })
}

// ─── Modal ────────────────────────────────────────────────────────────────────

type View = 'loading' | 'wallets' | 'qr' | 'connecting' | 'connected' | 'error'

const DEFAULT_ACCENT = '#F2B90C'
const INK_DARK = '#0A0B0D'
const INK_LIGHT = '#FFFFFF'
const BG_DARK = '#111317'
const BG_LIGHT = '#FFFFFF'

// ─── Color helpers (accent-aware ink and focus ring) ─────────────────────────

/** Parses an opaque `#rrggbb` value, the form canvases serialize sRGB colors to. */
function parseHex(v: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(v)
  if (!m) return null
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** True when the canvas returns the pixels it painted (within noise). */
function canvasReadsBack(ctx: CanvasRenderingContext2D): boolean {
  const ref = [53, 104, 228]
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = '#3568e4'
  ctx.fillRect(0, 0, 1, 1)
  const d = ctx.getImageData(0, 0, 1, 1).data
  return d[3] === 255 && ref.every((c, i) => Math.abs(d[i] - c) <= 2)
}

/**
 * Measures a CSS color as opaque sRGB [r, g, b] (0-255), or null when it cannot
 * be measured: rejected by the browser, an unresolved `var()`, or not opaque.
 * The color is painted onto a 1x1 canvas, so any syntax the browser supports
 * (hex, rgb, hsl, oklch, display-p3) is measured.
 */
function toRgb(color: string): [number, number, number] | null {
  try {
    let value = color
    // The canvas paints currentcolor as black, but in the modal it means the
    // button's own text color: it cannot be measured here.
    if (/^\s*currentcolor\s*$/i.test(value)) return null
    if (/var\(/i.test(value)) {
      // An undefined variable falls back to the inherited color: probe under
      // two different parent colors and reject the value if the result follows.
      const probe = (parentColor: string) => {
        const parent = document.createElement('div')
        parent.style.cssText = `display:none;color:${parentColor}`
        const child = document.createElement('span')
        child.style.color = value
        parent.appendChild(child)
        document.body.appendChild(parent)
        const c = getComputedStyle(child).color
        parent.remove()
        return c
      }
      const a = probe('rgb(1, 2, 3)'), b = probe('rgb(4, 5, 6)')
      if (a !== b) return null
      value = a
    }
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    // Two sentinels: a color the canvas rejects leaves the previous value.
    ctx.fillStyle = '#000000'
    ctx.fillStyle = value
    const first = String(ctx.fillStyle)
    ctx.fillStyle = '#ffffff'
    ctx.fillStyle = value
    if (String(ctx.fillStyle) !== first) return null
    // Anti-fingerprinting browsers can return fake pixel data. Paint a known
    // color first; if it does not read back, use the serialized fillStyle.
    if (!canvasReadsBack(ctx)) return parseHex(first)
    ctx.fillStyle = value
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, alpha] = ctx.getImageData(0, 0, 1, 1).data
    if (alpha !== 255) return null
    return [r, g, b]
  } catch {
    return null
  }
}

function luminance([r, g, b]: [number, number, number]): number {
  const ch = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const la = luminance(a), lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

interface AccentTokens { accent: string, ink: string, ringDark: string, ringLight: string }

/**
 * Picks readable text for buttons filled with the accent, and a focus ring that
 * stays visible (>= 3:1) on both the dark and the light card.
 */
function accentTokens(accentOpt: string | undefined): AccentTokens {
  // An accent that cannot be measured falls back to the default, so button
  // text is never guessed.
  const measured = accentOpt ? toRgb(accentOpt) : null
  const accent = measured ? accentOpt as string : DEFAULT_ACCENT
  const rgb = measured ?? [242, 185, 12]
  const white: [number, number, number] = [255, 255, 255]
  const ink: [number, number, number] = [10, 11, 13]
  const dark: [number, number, number] = [17, 19, 23]
  return {
    accent,
    ink: contrast(rgb, white) >= contrast(rgb, ink) ? INK_LIGHT : INK_DARK,
    ringDark: contrast(rgb, dark) >= 3 ? accent : '#F4F5F7',
    ringLight: contrast(rgb, white) >= 3 ? accent : INK_DARK,
  }
}

// ─── Icons (1.5px stroke, currentColor) ──────────────────────────────────────

const svg = (body: string, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`

const ICON = {
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>', 18),
  back: svg('<path d="M15 18l-6-6 6-6"/>', 18),
  chevron: svg('<path d="M9 18l6-6-6-6"/>', 18),
  qr: svg('<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1"/><path d="M14 14h2.5v2.5H14zM18 14h2.5M14 20.5h2.5M18 18v2.5h2.5"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 24),
  shield: svg('<path d="M12 3l7 3v5.5c0 4.2-2.9 7.9-7 9-4.1-1.1-7-4.8-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/>', 14),
  alert: svg('<path d="M12 9v4M12 16.5v.5"/><path d="M10.3 4.2L2.6 17.5A2 2 0 004.3 20.5h15.4a2 2 0 001.7-3L13.7 4.2a2 2 0 00-3.4 0z"/>', 20),
  update: svg('<path d="M12 4v10M7.5 9.5L12 14l4.5-4.5"/><path d="M5 19.5h14"/>', 20),
  play: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M3.6 2.2c-.2.2-.3.6-.3 1v17.6c0 .4.1.8.3 1l.1.1 9.9-9.9v-.2L3.7 2.1l-.1.1z"/><path d="M16.9 15.3l-3.3-3.3v-.2l3.3-3.3.1.1 3.9 2.2c1.1.6 1.1 1.7 0 2.3l-3.9 2.2h-.1z" opacity=".85"/><path d="M17 15.2L13.6 11.9 3.6 21.8c.4.4 1 .4 1.7.1L17 15.2"/><path d="M17 8.6L5.3 1.9c-.7-.4-1.3-.3-1.7.1l10 10L17 8.6z" opacity=".7"/></svg>',
  apple: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.8-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M13 3.5c.73-.83 1.94-1.46 2.94-1.5.13 1.17-.34 2.35-1.04 3.19-.69.85-1.83 1.51-2.95 1.42-.15-1.15.41-2.35 1.05-3.11z"/></svg>',
}

const LOGO_SVG = `
  <svg class="hdr-logo" viewBox="0 0 512 512" fill="none" aria-hidden="true" focusable="false">
    <rect width="512" height="512" rx="112" fill="#0B1626"/>
    <g stroke-linecap="round" stroke-width="46">
      <line x1="150" y1="148" x2="256" y2="364" stroke="#0284C7"/>
      <line x1="362" y1="148" x2="256" y2="364" stroke="#38BDF8"/>
    </g>
    <circle cx="150" cy="148" r="38" fill="#0B1626" stroke="#0284C7" stroke-width="18"/>
    <circle cx="362" cy="148" r="38" fill="#0B1626" stroke="#38BDF8" stroke-width="18"/>
    <circle cx="256" cy="364" r="40" fill="#F2B90C"/>
  </svg>`

// ─── Styles ───────────────────────────────────────────────────────────────────

const CSS = `
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
button,a{font:inherit;color:inherit}
button{background:none;border:0;cursor:pointer;-webkit-tap-highlight-color:transparent}
a{text-decoration:none}
:focus{outline:2px solid var(--ring);outline-offset:2px}
:focus:not(:focus-visible){outline:none}
.modal:focus{outline:none}
.sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}

/* Overlay */
.overlay{position:fixed;inset:0;z-index:999999;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(10,11,13,.62);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);animation:fade .18s ease-out both}
@keyframes fade{from{opacity:0}to{opacity:1}}

/* Card */
.modal{
  --bg:${BG_DARK};--sf:#181B20;--sf2:#20242B;--bd:rgba(255,255,255,.08);--bd2:rgba(255,255,255,.16);
  --tx:#F4F5F7;--tx2:#A3A9B4;--ok:#34D399;--warn:#F5B946;--err:#F87171;--ring:var(--ring-d);
  position:relative;width:100%;max-width:380px;max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow:auto;overscroll-behavior:contain;
  background:var(--bg);color:var(--tx);border:1px solid var(--bd);border-radius:20px;
  box-shadow:0 24px 64px rgba(0,0,0,.45);
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;
  font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;
  animation:rise .22s cubic-bezier(.2,.8,.2,1) both}
.modal.light{--bg:${BG_LIGHT};--sf:#F4F5F7;--sf2:#ECEEF2;--bd:rgba(10,11,13,.08);--bd2:rgba(10,11,13,.18);
  --tx:#0A0B0D;--tx2:#565C66;--ok:#047857;--warn:#92400E;--err:#B91C1C;--ring:var(--ring-l);
  box-shadow:0 24px 64px rgba(10,11,13,.18)}
@keyframes rise{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}

/* Header */
.hdr{display:flex;align-items:center;gap:10px;padding:16px 12px 0 20px}
.hdr-logo{flex-shrink:0;width:24px;height:24px}
.hdr-t{flex:1;min-width:0;font-size:16px;font-weight:600;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.icon-btn{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:10px;color:var(--tx2);transition:background-color .15s,color .15s}
.icon-btn:hover{background:var(--sf);color:var(--tx)}
.sub{padding:4px 20px 0;color:var(--tx2);font-size:13px}

/* Wallet list */
.wlist{display:flex;flex-direction:column;gap:8px;padding:16px 12px 4px}
.wrow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}
.wi{display:flex;align-items:center;gap:12px;min-width:0;padding:10px 10px 10px 12px;border-radius:14px;background:var(--sf);border:1px solid transparent;text-align:left;transition:background-color .15s,border-color .15s}
.wi:hover,.qr-btn:hover{background:var(--sf2);border-color:var(--bd2)}
.wico{flex-shrink:0;width:44px;height:44px;border-radius:10px;overflow:hidden;background:var(--sf2)}
.wico img{display:block;width:100%;height:100%;object-fit:cover}
.winfo{flex:1;min-width:0}
.wn,.wd{display:block}
.wn{font-size:15px;font-weight:600;line-height:1.3}
.wd{margin-top:2px;color:var(--tx2);font-size:13px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wchev{flex-shrink:0;display:flex;color:var(--tx2)}
.qr-btn{display:flex;align-items:center;justify-content:center;width:52px;border-radius:14px;background:var(--sf);border:1px solid transparent;color:var(--tx2);transition:background-color .15s,border-color .15s,color .15s}
.qr-btn:hover{color:var(--tx)}

/* Loading */
.loading{display:flex;flex-direction:column;gap:8px;padding:16px 12px 4px}
.sk-row{display:flex;align-items:center;gap:12px;height:66px;padding:0 12px;border-radius:14px;background:var(--sf)}
.sk{border-radius:8px;background:var(--sf2);animation:pulse 1.4s ease-in-out infinite}
.sk-i{width:44px;height:44px;border-radius:10px}
.sk-l{flex:1;display:flex;flex-direction:column;gap:8px}
.sk-n{width:40%;height:12px}
.sk-d{width:62%;height:10px}
@keyframes pulse{50%{opacity:.5}}

/* Empty */
.empty{display:flex;flex-direction:column;align-items:center;gap:12px;padding:28px 24px 12px;text-align:center}

/* Footer */
.foot{display:flex;align-items:center;justify-content:center;gap:6px;padding:12px 16px 16px;color:var(--tx2);font-size:12px}
.foot img{border-radius:3px}

/* Buttons */
.btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:44px;padding:10px 16px;border-radius:12px;font-size:15px;font-weight:600;line-height:1.2;text-align:center;transition:opacity .15s,background-color .15s,border-color .15s}
.btn-primary{background:var(--ac);color:var(--ac-ink)}
.btn-primary:hover{opacity:.9}
.btn-secondary{background:var(--sf);border:1px solid var(--bd2);color:var(--tx)}
.btn-secondary:hover{background:var(--sf2)}
.btn-inline{width:auto;padding:10px 20px}

/* QR view */
.qrp{display:flex;flex-direction:column;align-items:center;gap:14px;padding:8px 20px 4px}
.back{align-self:flex-start;display:inline-flex;align-items:center;gap:2px;min-height:36px;margin-left:-8px;padding:0 10px 0 4px;border-radius:10px;color:var(--tx2);font-size:13px;transition:background-color .15s,color .15s}
.back:hover{background:var(--sf);color:var(--tx)}
.qrbox{position:relative;display:flex;align-items:center;justify-content:center;width:232px;height:232px;padding:14px;border-radius:16px;background:#FFFFFF;box-shadow:0 0 0 1px var(--bd)}
.qrbox svg{display:block;width:204px;height:204px}
.qrlogo{position:absolute;display:flex;align-items:center;justify-content:center;width:48px;height:48px;border-radius:12px;background:#FFFFFF;box-shadow:0 0 0 4px #FFFFFF}
.qrlogo img{width:40px;height:40px;border-radius:9px;object-fit:cover}
.hint{max-width:30ch;color:var(--tx2);font-size:13px;text-align:center}
.get{display:flex;flex-direction:column;align-items:center;gap:10px;width:100%;padding-top:4px}
.get-t{display:flex;align-items:center;gap:10px;width:100%;color:var(--tx2);font-size:12px;white-space:nowrap}
.get-t::before,.get-t::after{content:'';flex:1;height:1px;background:var(--bd)}
.stores{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:8px;width:100%}
.stores .btn{font-size:14px;font-weight:500}

/* Status panels */
.ctr{display:flex;flex-direction:column;align-items:center;gap:8px;padding:24px 24px 8px;text-align:center}
.ctr .btn{margin-top:12px}
.ctr .btn + .btn{margin-top:0}
.st{font-size:17px;font-weight:600;line-height:1.3}
.sd{max-width:32ch;color:var(--tx2);font-size:14px}
.spin{width:40px;height:40px;margin-bottom:8px;border-radius:50%;border:3px solid var(--sf2);border-top-color:var(--ac);animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.badge-ic{display:flex;align-items:center;justify-content:center;width:52px;height:52px;margin-bottom:8px;border-radius:50%}
.badge-ic.ok{color:var(--ok);background:rgba(52,211,153,.14);background:color-mix(in srgb,var(--ok) 14%,transparent)}
.badge-ic.err{color:var(--err);background:rgba(248,113,113,.14);background:color-mix(in srgb,var(--err) 14%,transparent)}
.acct{font-size:17px;font-weight:600;line-height:1.3;word-break:break-all}
.verified{display:inline-flex;align-items:center;gap:4px;padding:3px 10px 3px 8px;border-radius:999px;color:var(--ok);background:rgba(52,211,153,.12);background:color-mix(in srgb,var(--ok) 12%,transparent);font-size:12px;font-weight:600}
.key{max-width:100%;padding:4px 10px;border-radius:8px;background:var(--sf);color:var(--tx2);font-family:ui-monospace,'SF Mono',Menlo,monospace;font-size:12px;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.muted{color:var(--tx2);font-size:12px}
.detail{max-width:100%;color:var(--tx2);font-family:ui-monospace,'SF Mono',Menlo,monospace;font-size:11px;word-break:break-word}

/* Notice: wallet too old for protocol v2 */
.notice{display:flex;gap:10px;width:100%;margin-top:4px;padding:12px;border-radius:12px;text-align:left;color:var(--tx);background:rgba(245,185,70,.12);border:1px solid rgba(245,185,70,.4);background:color-mix(in srgb,var(--warn) 12%,transparent);border-color:color-mix(in srgb,var(--warn) 40%,transparent)}
.notice-slot{display:contents}
.notice-ic{flex-shrink:0;display:flex;color:var(--warn)}
.notice-t{font-size:14px;font-weight:600;line-height:1.3}
.notice-d{margin-top:2px;color:var(--tx2);font-size:13px}
.notice a{display:inline-block;margin-top:6px;font-size:13px;font-weight:600;color:var(--tx);text-decoration:underline;text-underline-offset:2px}
.wrap-notice{padding:0 12px}

/* Phone: bottom sheet */
@media (max-width:480px){
  .overlay{align-items:flex-end;padding:0}
  .modal{max-width:none;max-height:92vh;max-height:92dvh;border-radius:20px 20px 0 0;border-bottom:0;padding-bottom:env(safe-area-inset-bottom);animation-name:sheet}
  .icon-btn{width:44px;height:44px}
  .back{min-height:44px}
}
@keyframes sheet{from{transform:translateY(24px);opacity:0}to{transform:none;opacity:1}}

@media (prefers-reduced-motion:reduce){
  .overlay,.modal{animation:none}
  .sk{animation:none}
  .spin{animation-duration:1.6s}
  *{transition:none !important}
}
`

const FOCUSABLE = 'button:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])'

class VexConnectModal {
  private host: HTMLElement
  private shadow: ShadowRoot
  private vc: VexConnect
  private wallets: WalletEntry[]
  private selected: WalletEntry | null = null
  private view: View = 'loading'
  private errMsg = ''
  private legacyWallet = false
  private connectStarted = false
  private autoOpenedFor: string | null = null
  private mounted = false
  private session: VexSession | null = null
  private dark: boolean
  private accent: AccentTokens
  private live: HTMLElement | null = null
  private returnFocus: Element | null = null
  private resolve: (r: VexConnectResult) => void
  private reject: (e: Error) => void

  constructor(
    private opts: VexConnectModalOptions,
    initialWallets: WalletEntry[] | null,
    resolve: (r: VexConnectResult) => void,
    reject: (e: Error) => void,
  ) {
    this.resolve = resolve
    this.reject = reject
    this.wallets = initialWallets ?? []
    if (initialWallets !== null) this.view = 'wallets'
    this.dark = opts.theme === 'dark' ||
      (opts.theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    this.accent = accentTokens(safeCssColor(opts.accentColor))

    this.vc = this.makeVc()
    this.host = document.createElement('div')
    this.shadow = this.host.attachShadow({ mode: 'open' })
  }

  private makeVc() {
    const vc = new VexConnect({
      dappName: this.opts.dappName,
      dappUrl: this.opts.dappUrl,
      dappIcon: this.opts.dappIcon,
      connectTimeoutMs: this.opts.connectTimeoutMs,
      chainId: this.opts.chainId,
      requireV2: this.opts.requireV2,
      rpcUrl: this.opts.rpcUrl,
      verifyAccountKey: this.opts.verifyAccountKey,
    })
    vc.on('disconnect', () => { if (this.vc === vc && this.session) this.unmount() })
    vc.on('error', (e) => { if (this.vc === vc && this.mounted) this.showErr(e.message) })
    vc.on('legacyWallet', () => {
      if (this.vc !== vc || this.legacyWallet || !this.mounted) return
      this.legacyWallet = true
      // Insert the notice in place: a full render would re-run the wallet
      // auto-open on phones and move keyboard focus.
      const slot = this.shadow.querySelector<HTMLElement>('.notice-slot')
      if (slot && !slot.firstChild) slot.appendChild(this.buildLegacyNotice())
      this.announce(`${this.walletName()} needs an update before it can connect.`)
    })
    this.connectStarted = false
    this.autoOpenedFor = null
    this.legacyWallet = false
    return vc
  }

  mount() {
    this.mounted = true
    this.returnFocus = document.activeElement
    document.body.appendChild(this.host)
    this.render()
    document.addEventListener('keydown', this.onKey)
  }

  /** Called after registry fetch completes. Transitions loading → wallets. */
  setWallets(wallets: WalletEntry[]) {
    this.wallets = sanitizeWallets(wallets)
    if (this.view === 'loading') {
      this.view = 'wallets'
      this.render()
    }
  }

  private unmount() {
    if (!this.mounted) return
    this.mounted = false
    document.removeEventListener('keydown', this.onKey)
    this.host.remove()
    const back = this.returnFocus as HTMLElement | null
    if (back && typeof back.focus === 'function' && back.isConnected) back.focus()
  }

  private dismiss() {
    this.vc.disconnect()
    this.unmount()
    this.reject(new Error('User closed'))
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); this.dismiss(); return }
    if (e.key !== 'Tab') return
    // Keep keyboard focus inside the dialog.
    const modal = this.shadow.querySelector<HTMLElement>('.modal')
    if (!modal) return
    const items = Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (items.length === 0) return
    const first = items[0], last = items[items.length - 1]
    const active = this.shadow.activeElement as HTMLElement | null
    const inside = !!active && items.includes(active)
    if (e.shiftKey && (!inside || active === first)) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && (!inside || active === last)) { e.preventDefault(); (inside ? first : items[0]).focus() }
  }

  private walletName() { return this.selected?.name ?? 'Your wallet' }

  private announce(text: string) {
    if (this.live) this.live.textContent = text
  }

  private render() {
    // After the first mount, only the card's content is replaced, so the
    // overlay does not blink on every state change.
    const existing = this.shadow.querySelector<HTMLElement>('.modal')
    if (existing) {
      existing.innerHTML = ''
      existing.appendChild(this.buildHeader())
      existing.appendChild(this.buildBody())
      this.focusView(existing)
      return
    }

    this.shadow.innerHTML = ''

    const style = document.createElement('style')
    const a = this.accent
    style.textContent = CSS +
      `.modal{--ac:${a.accent};--ac-ink:${a.ink};--ring-d:${a.ringDark};--ring-l:${a.ringLight}}`
    this.shadow.appendChild(style)

    const overlay = document.createElement('div')
    overlay.className = 'overlay'
    overlay.addEventListener('click', (e) => { if (e.target === overlay) this.dismiss() })

    const modal = document.createElement('div')
    modal.className = `modal${!this.dark ? ' light' : ''}`
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    modal.setAttribute('aria-labelledby', 'vc-title')
    modal.tabIndex = -1

    modal.appendChild(this.buildHeader())
    modal.appendChild(this.buildBody())
    overlay.appendChild(modal)

    this.live = document.createElement('div')
    this.live.className = 'sr'
    this.live.setAttribute('role', 'status')
    this.live.setAttribute('aria-live', 'polite')
    overlay.appendChild(this.live)

    this.shadow.appendChild(overlay)
    modal.focus({ preventScroll: true })
  }

  /** Moves focus to the main control of the current view. */
  private focusView(modal: HTMLElement) {
    const target = modal.querySelector<HTMLElement>('[data-autofocus]') ??
      modal.querySelector<HTMLElement>('.wi') ?? modal
    target.focus({ preventScroll: true })
  }

  private buildHeader() {
    const titles: Record<View, string> = {
      loading: 'Connect a wallet',
      wallets: 'Connect a wallet',
      qr: 'Scan to connect',
      connecting: 'Waiting for approval',
      connected: 'Connected',
      error: 'Connection failed',
    }
    const frag = document.createDocumentFragment()
    const h = document.createElement('div')
    h.className = 'hdr'
    h.innerHTML = `${LOGO_SVG}<h2 class="hdr-t" id="vc-title">${titles[this.view]}</h2>`

    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'icon-btn'
    x.setAttribute('aria-label', 'Close')
    x.innerHTML = ICON.close
    x.addEventListener('click', () => this.dismiss())
    h.appendChild(x)
    frag.appendChild(h)

    if (this.view === 'wallets' || this.view === 'loading') {
      const sub = document.createElement('p')
      sub.className = 'sub'
      sub.textContent = `Choose a wallet to connect to ${this.opts.dappName}.`
      frag.appendChild(sub)
    }
    return frag
  }

  private buildBody() {
    switch (this.view) {
      case 'loading':    return this.buildLoading()
      case 'wallets':    return this.buildWallets()
      case 'qr':         return this.buildQr()
      case 'connecting': return this.buildConnecting()
      case 'connected':  return this.buildConnected()
      case 'error':      return this.buildError()
    }
  }

  private buildLoading() {
    const wrap = document.createElement('div')
    const p = document.createElement('div')
    p.className = 'loading'
    p.setAttribute('aria-busy', 'true')
    p.setAttribute('aria-label', 'Loading wallets')
    for (let i = 0; i < 2; i++) {
      p.insertAdjacentHTML('beforeend', `
        <div class="sk-row" aria-hidden="true">
          <div class="sk sk-i"></div>
          <div class="sk-l"><div class="sk sk-n"></div><div class="sk sk-d"></div></div>
        </div>`)
    }
    wrap.appendChild(p)
    wrap.appendChild(this.buildFooter())
    return wrap
  }

  private buildWallets() {
    const wrap = document.createElement('div')

    if (this.wallets.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty'
      empty.innerHTML = `<p class="st">No wallets available</p>
        <p class="sd">The wallet list could not be loaded. Check your connection and try again.</p>`
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'btn btn-secondary btn-inline'
      retry.dataset.autofocus = ''
      retry.textContent = 'Try again'
      retry.addEventListener('click', () => {
        this.view = 'loading'
        this.render()
        void fetchWallets().then((w) => this.setWallets(w))
      })
      empty.appendChild(retry)
      wrap.appendChild(empty)
      wrap.appendChild(this.buildFooter())
      return wrap
    }

    const list = document.createElement('ul')
    list.className = 'wlist'
    list.setAttribute('role', 'list')
    for (const w of this.wallets) {
      const row = document.createElement('li')
      row.className = 'wrow'

      // Main area: opens the wallet by deep link, or the QR view if it has none.
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'wi'
      btn.innerHTML = `
        <span class="wico"><img src="${escapeHtml(w.iconUrl)}" alt="" width="44" height="44"/></span>
        <span class="winfo">
          <span class="wn">${escapeHtml(w.name)}</span>
          ${w.description ? `<span class="wd">${escapeHtml(w.description)}</span>` : ''}
        </span>
        <span class="wchev">${ICON.chevron}</span>`
      btn.addEventListener('click', () => {
        this.selected = w
        this.view = w.deepLinkScheme ? 'connecting' : 'qr'
        this.render()
        this.startConnect()
      })
      row.appendChild(btn)

      const qrBtn = document.createElement('button')
      qrBtn.type = 'button'
      qrBtn.className = 'qr-btn'
      qrBtn.setAttribute('aria-label', `Show QR code for ${w.name}`)
      qrBtn.title = 'Show QR code'
      qrBtn.innerHTML = ICON.qr
      qrBtn.addEventListener('click', () => {
        this.selected = w
        this.view = 'qr'
        this.render()
        this.startConnect()
      })
      row.appendChild(qrBtn)

      list.appendChild(row)
    }
    wrap.appendChild(list)
    wrap.appendChild(this.buildFooter())
    return wrap
  }

  private buildBack() {
    const back = document.createElement('button')
    back.type = 'button'
    back.className = 'back'
    back.innerHTML = `${ICON.back}<span>All wallets</span>`
    back.addEventListener('click', () => { this.view = 'wallets'; this.render() })
    return back
  }

  /** Inline notice shown when a wallet too old for protocol v2 approved. */
  private buildLegacyNotice() {
    const w = this.selected
    const name = this.walletName()
    const n = document.createElement('div')
    n.className = 'notice'
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent)
    const store = w ? (isIos ? w.appStoreUrl : w.playStoreUrl) ?? w.playStoreUrl ?? w.appStoreUrl : undefined
    n.innerHTML = `
      <span class="notice-ic">${ICON.update}</span>
      <div>
        <p class="notice-t">Update ${escapeHtml(name)} to connect</p>
        <p class="notice-d">This version can't prove which account you're using, and ${escapeHtml(this.opts.dappName)} only accepts wallets that can. Update the app, then try again.</p>
        ${store ? `<a href="${escapeHtml(store)}" target="_blank" rel="noopener noreferrer">Update ${escapeHtml(name)}</a>` : ''}
      </div>`
    return n
  }

  private noticeSlot() {
    const slot = document.createElement('div')
    slot.className = 'notice-slot'
    if (this.legacyWallet) slot.appendChild(this.buildLegacyNotice())
    return slot
  }

  private buildQr() {
    const wrap = document.createElement('div')
    const p = document.createElement('div')
    p.className = 'qrp'
    p.appendChild(this.buildBack())

    const qrBox = document.createElement('div')
    qrBox.className = 'qrbox'
    qrBox.id = 'vc-qr'
    qrBox.setAttribute('role', 'img')
    qrBox.setAttribute('aria-label', `QR code to connect with ${this.walletName()}`)
    p.appendChild(qrBox)

    const hint = document.createElement('p')
    hint.className = 'hint'
    hint.textContent = `Scan with ${this.selected?.name ?? 'your wallet'} on your phone.`
    p.appendChild(hint)

    p.appendChild(this.noticeSlot())

    const w = this.selected
    if (w?.deepLinkScheme) {
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'btn btn-primary'
      openBtn.textContent = `Open ${w.name}`
      openBtn.addEventListener('click', () => { window.location.href = walletOpenUrl(w, this.vc.getUri()) })
      p.appendChild(openBtn)
    }

    if (w && (w.playStoreUrl || w.appStoreUrl)) {
      const get = document.createElement('div')
      get.className = 'get'
      get.innerHTML = `<p class="get-t">Don't have ${escapeHtml(w.name)}?</p>`
      const stores = document.createElement('div')
      stores.className = 'stores'
      if (w.playStoreUrl) stores.appendChild(this.storeLink(w.playStoreUrl, 'Google Play', ICON.play))
      if (w.appStoreUrl) stores.appendChild(this.storeLink(w.appStoreUrl, 'App Store', ICON.apple))
      get.appendChild(stores)
      p.appendChild(get)
    }

    wrap.appendChild(p)
    wrap.appendChild(this.buildFooter())

    requestAnimationFrame(() => this.renderQr())
    return wrap
  }

  private storeLink(href: string, label: string, icon: string) {
    const a = document.createElement('a')
    a.className = 'btn btn-secondary'
    a.href = href
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    a.innerHTML = `${icon}<span>${label}</span>`
    return a
  }

  private async renderQr() {
    const el = this.shadow.getElementById('vc-qr')
    if (!el) return
    const uri = this.selected ? walletOpenUrl(this.selected, this.vc.getUri()) : this.vc.getUri()
    try {
      el.innerHTML = await QRCode.toString(uri, {
        type: 'svg', margin: 0,
        color: { dark: '#0A0B0D', light: '#FFFFFF' },
        errorCorrectionLevel: 'H',
        width: 204,
      })
      if (this.selected?.iconUrl) {
        const logo = document.createElement('div')
        logo.className = 'qrlogo'
        logo.innerHTML = `<img src="${escapeHtml(this.selected.iconUrl)}" alt=""/>`
        el.appendChild(logo)
      }
    } catch { el.textContent = uri }
  }

  private startConnect() {
    // One pairing per VexConnect instance: going back and picking another
    // wallet reuses the same pairing URI.
    if (this.connectStarted) return
    this.connectStarted = true
    const vc = this.vc
    vc.connect()
      .then((s) => {
        if (this.vc !== vc) return
        if (this.selected) {
          vc.setWalletInfo(this.selected.deepLinkScheme ?? null, this.selected.name)
        }
        this.session = s
        this.view = 'connected'
        this.render()
        this.announce(`Connected as ${s.account}.`)
        setTimeout(() => { this.unmount(); this.resolve({ session: s, bridge: vc }) }, 1500)
      })
      .catch((e: Error) => {
        if (this.vc !== vc || !this.mounted) return
        if (!e.message.includes('User closed')) this.showErr(e.message)
      })
  }

  private buildConnecting() {
    const p = document.createElement('div')
    p.className = 'ctr'
    const name = this.walletName()
    p.innerHTML = `
      <div class="spin" aria-hidden="true"></div>
      <p class="st">Approve in ${escapeHtml(name)}</p>
      <p class="sd">Open ${escapeHtml(name)} and approve the request from ${escapeHtml(this.opts.dappName)}.</p>`

    p.appendChild(this.noticeSlot())

    const wallet = this.selected
    if (wallet?.deepLinkScheme) {
      const uri = walletOpenUrl(wallet, this.vc.getUri())

      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'btn btn-primary'
      openBtn.dataset.autofocus = ''
      openBtn.textContent = `Open ${wallet.name}`

      const tryOpen = () => {
        let appOpened = false
        const onVisibility = () => { if (document.hidden) appOpened = true }
        document.addEventListener('visibilitychange', onVisibility)
        window.location.href = uri
        setTimeout(() => {
          document.removeEventListener('visibilitychange', onVisibility)
          if (!appOpened && !this.session) {
            const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent)
            const storeUrl = isIos ? wallet.appStoreUrl : wallet.playStoreUrl
            if (storeUrl && !p.querySelector('.get-app')) {
              const a = document.createElement('a')
              a.className = 'btn btn-secondary get-app'
              a.href = storeUrl
              a.target = '_blank'
              a.rel = 'noopener noreferrer'
              a.textContent = `Get ${wallet.name}`
              p.appendChild(a)
            }
          }
        }, 2500)
      }

      openBtn.addEventListener('click', tryOpen)
      p.appendChild(openBtn)

      // On a phone, open the wallet right away.
      if (this.autoOpenedFor !== wallet.id && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) {
        this.autoOpenedFor = wallet.id
        requestAnimationFrame(tryOpen)
      }
    }

    const wrap = document.createElement('div')
    const back = document.createElement('div')
    back.style.padding = '8px 20px 0'
    back.appendChild(this.buildBack())
    wrap.appendChild(back)
    wrap.appendChild(p)
    wrap.appendChild(this.buildFooter())
    return wrap
  }

  private buildConnected() {
    const p = document.createElement('div')
    p.className = 'ctr'
    const s = this.session
    const pubKey = s?.publicKey ?? ''
    const pubKeyTrunc = pubKey.length > 20 ? pubKey.slice(0, 10) + '…' + pubKey.slice(-8) : pubKey
    p.innerHTML = `
      <div class="badge-ic ok">${ICON.check}</div>
      <p class="acct">${escapeHtml(s?.account)}</p>
      ${s?.accountVerified ? `<span class="verified">${ICON.shield}Account verified</span>` : ''}
      ${pubKey ? `<p class="key" title="${escapeHtml(pubKey)}">${escapeHtml(pubKeyTrunc)}</p>` : ''}
      <p class="muted">Closing…</p>`
    const wrap = document.createElement('div')
    wrap.appendChild(p)
    wrap.appendChild(this.buildFooter())
    return wrap
  }

  /** Turns SDK error text into a short message for people. */
  private friendlyError(raw: string): { title: string, text: string, known?: boolean } {
    const m = raw.toLowerCase()
    if (m.includes('timed out') && this.legacyWallet) {
      return {
        title: `Update ${this.walletName()}`,
        text: `This version of ${this.walletName()} can't connect to ${this.opts.dappName}. Update the app, then try again.`,
        known: true,
      }
    }
    if (m.includes('timed out')) {
      return { title: 'No response from the wallet', text: 'The request expired before it was approved. Try again, then approve it in your wallet.', known: true }
    }
    if (m.includes('verified on-chain')) {
      return { title: "Couldn't verify the account", text: "The wallet's approval did not match the account on chain. Try again, or connect a different account.", known: true }
    }
    if (m.includes('websocket') || m.includes('connection closed')) {
      return { title: "Couldn't reach VexConnect", text: 'Check your internet connection and try again.', known: true }
    }
    if (m.includes('reject') || m.includes('declin') || m.includes('denied') || m.includes('cancel')) {
      return { title: 'Request declined', text: 'The connection was declined in the wallet.', known: true }
    }
    return { title: "Couldn't connect", text: 'Something went wrong. Try again.' }
  }

  private buildError() {
    const p = document.createElement('div')
    p.className = 'ctr'
    const { title, text, known } = this.friendlyError(this.errMsg)
    const detail = known ? '' : this.errMsg.replace(/^VexConnect:\s*/, '')
    p.innerHTML = `
      <div class="badge-ic err">${ICON.alert}</div>
      <p class="st">${escapeHtml(title)}</p>
      <p class="sd">${escapeHtml(text)}</p>
      ${detail ? `<p class="detail">${escapeHtml(detail)}</p>` : ''}`
    const r = document.createElement('button')
    r.type = 'button'
    r.className = 'btn btn-primary'
    r.dataset.autofocus = ''
    r.textContent = 'Try again'
    r.addEventListener('click', () => {
      this.vc.disconnect()
      this.vc = this.makeVc()
      this.view = 'wallets'; this.selected = null; this.errMsg = ''
      this.render()
    })
    p.appendChild(r)
    const wrap = document.createElement('div')
    wrap.appendChild(p)
    wrap.appendChild(this.buildFooter())
    return wrap
  }

  private buildFooter() {
    const f = document.createElement('div')
    f.className = 'foot'
    f.innerHTML = `<img src="${VEXCONNECT_LOGO}" width="14" height="14" alt="" aria-hidden="true"/><span>Secured by VexConnect</span>`
    return f
  }

  private showErr(msg: string) {
    if (this.view === 'error' && this.errMsg) return
    this.errMsg = msg
    this.view = 'error'
    this.render()
    this.announce(this.friendlyError(msg).title)
  }
}
