// Helpers that keep wallet-registry data and other untrusted strings from
// turning into markup, script URLs or CSS in the dApp page.

import type { WalletEntry } from './modal.js'

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Escapes a value for use inside HTML text or a quoted attribute. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c])
}

// Schemes that can run script or read local data when navigated to.
const UNSAFE_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:', 'file:', 'blob:', 'about:', 'http:'])

function pageOrigin(): string | undefined {
  return typeof location !== 'undefined' ? location.origin : undefined
}

/**
 * Accepts an image URL that is https, or same-origin with the page (so a dApp
 * can pass a relative icon path). Returns the absolute URL or undefined.
 */
export function safeImageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const origin = pageOrigin()
    const url = origin ? new URL(value.trim(), origin) : new URL(value.trim())
    if (url.protocol === 'https:' || (origin !== undefined && url.origin === origin)) return url.href
  } catch { /* invalid URL */ }
  return undefined
}

/** Accepts only absolute https URLs (app store pages). */
export function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

/**
 * Accepts a wallet deep link or universal link: https, or a custom app scheme
 * such as `vexvault://`. Rejects schemes that can run script in the page.
 */
export function safeAppLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const link = value.trim()
  const match = /^([a-z][a-z0-9+.-]*:)/i.exec(link)
  if (!match || UNSAFE_SCHEMES.has(match[1].toLowerCase())) return undefined
  if (/[\s<>"'`]/.test(link)) return undefined
  return link
}

/** Accepts a CSS colour (hex, rgb/rgba/hsl/hsla or a named colour), nothing else. */
export function safeCssColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const color = value.trim()
  const ok =
    /^#[0-9a-f]{3,8}$/i.test(color) ||
    /^(rgb|rgba|hsl|hsla)\(\s*[-0-9.%,\s/a-z]*\)$/i.test(color) ||
    /^[a-z]{3,20}$/i.test(color)
  return ok ? color : undefined
}

function optionalText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined
}

/**
 * Validates wallet entries from the registry or from the dApp. Entries without
 * an id, a name or a safe icon are dropped; unsafe optional links are removed.
 */
export function sanitizeWallets(input: unknown): WalletEntry[] {
  if (!Array.isArray(input)) return []
  const wallets: WalletEntry[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const w = raw as Record<string, unknown>
    const id = optionalText(w.id, 64)
    const name = optionalText(w.name, 64)
    const iconUrl = safeImageUrl(w.iconUrl)
    if (!id || !name || !iconUrl) continue
    wallets.push({
      id,
      name,
      iconUrl,
      description: optionalText(w.description, 160),
      deepLinkScheme: safeAppLink(w.deepLinkScheme),
      universalLink: safeAppLink(w.universalLink),
      playStoreUrl: safeHttpsUrl(w.playStoreUrl),
      appStoreUrl: safeHttpsUrl(w.appStoreUrl),
    })
  }
  return wallets
}
