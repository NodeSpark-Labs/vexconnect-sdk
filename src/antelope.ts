// Antelope (EOSIO) key and signature helpers used by protocol v2 to check
// that the wallet answering a pairing really controls the account it names.
//
// Formats handled:
//   public key: legacy "VEX…" / "EOS…"  = base58(compressed33 + ripemd160(compressed33)[0..4])
//               "PUB_K1_…"              = base58(compressed33 + ripemd160(compressed33 + "K1")[0..4])
//   signature:  "SIG_K1_…"              = base58(sig65 + ripemd160(sig65 + "K1")[0..4]),
//               sig65 = recovery byte (27 + 4 + recId) | r (32) | s (32)

import { secp256k1 } from '@noble/curves/secp256k1.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'

/** Vexanium mainnet chain id. */
export const VEXANIUM_CHAIN_ID = 'f9f432b1851b5c179d2091a96f593aaed50ec7466b74f89301f957a83e56ce1f'

/** Max clock difference accepted for the timestamp inside a signed approval. */
export const APPROVE_MAX_SKEW_SEC = 300

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
// BigInt() calls instead of literals: the build targets below ES2020.
const N0 = BigInt(0), N58 = BigInt(58), N256 = BigInt(256)
const LEGACY_PREFIXES = ['VEX', 'EOS']

export function base58Decode(s: string): Uint8Array {
  let n = N0
  for (const c of s) {
    const i = B58.indexOf(c)
    if (i < 0) throw new Error('invalid base58')
    n = n * N58 + BigInt(i)
  }
  const bytes: number[] = []
  while (n > N0) { bytes.unshift(Number(n % N256)); n /= N256 }
  for (const c of s) { if (c !== '1') break; bytes.unshift(0) }
  return Uint8Array.from(bytes)
}

export function base58Encode(b: Uint8Array): string {
  let n = N0
  for (const x of b) n = n * N256 + BigInt(x)
  let out = ''
  while (n > N0) { out = B58[Number(n % N58)] + out; n /= N58 }
  for (const x of b) { if (x !== 0) break; out = '1' + out }
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

const K1 = new TextEncoder().encode('K1')

function checksumOk(data: Uint8Array, check: Uint8Array, suffix?: Uint8Array): boolean {
  const h = ripemd160(suffix ? concat(data, suffix) : data).subarray(0, 4)
  return h.length === check.length && h.every((v, i) => v === check[i])
}

/** Returns the 33-byte compressed secp256k1 key, or null if the string is not a valid K1 public key. */
export function parsePublicKey(key: string): Uint8Array | null {
  try {
    let raw: Uint8Array
    let suffix: Uint8Array | undefined
    if (key.startsWith('PUB_K1_')) {
      raw = base58Decode(key.slice(7)); suffix = K1
    } else {
      const prefix = LEGACY_PREFIXES.find(p => key.startsWith(p))
      if (!prefix) return null
      raw = base58Decode(key.slice(prefix.length))
    }
    if (raw.length !== 37) return null
    const pub = raw.subarray(0, 33)
    if (!checksumOk(pub, raw.subarray(33), suffix)) return null
    secp256k1.Point.fromBytes(pub) // throws if not on the curve
    return Uint8Array.from(pub)
  } catch {
    return null
  }
}

/** Formats a 33-byte compressed key as "PUB_K1_…". */
export function formatPublicKey(pub: Uint8Array): string {
  return 'PUB_K1_' + base58Encode(concat(pub, ripemd160(concat(pub, K1)).subarray(0, 4)))
}

/** Formats a 65-byte Antelope signature (recovery byte + r + s) as "SIG_K1_…". */
export function formatSignature(sig65: Uint8Array): string {
  return 'SIG_K1_' + base58Encode(concat(sig65, ripemd160(concat(sig65, K1)).subarray(0, 4)))
}

/** Returns the 65-byte signature, or null if the string is not a valid SIG_K1. */
export function parseSignature(sig: string): Uint8Array | null {
  try {
    if (!sig.startsWith('SIG_K1_')) return null
    const raw = base58Decode(sig.slice(7))
    if (raw.length !== 69) return null
    const s = raw.subarray(0, 65)
    if (!checksumOk(s, raw.subarray(65), K1)) return null
    return Uint8Array.from(s)
  } catch {
    return null
  }
}

/** True if `sig` is a valid signature over the 32-byte `digest` by `publicKey`. */
export function verifyDigest(digest: Uint8Array, sig: string, publicKey: string): boolean {
  const pub = parsePublicKey(publicKey)
  const s = parseSignature(sig)
  if (!pub || !s) return false
  try {
    return secp256k1.verify(s.subarray(1), digest, pub, { prehash: false, lowS: false, format: 'compact' })
  } catch {
    return false
  }
}

/** True if two public key strings (any supported format) are the same key. */
export function samePublicKey(a: string, b: string): boolean {
  const x = parsePublicKey(a)
  const y = parsePublicKey(b)
  return !!x && !!y && x.every((v, i) => v === y[i])
}

export interface ApproveProof {
  sid: string
  /** dApp X25519 public key, base64url as in the pairing URI. */
  dappPub: string
  /** Wallet X25519 public key, base64url as sent with session_approve. */
  walletPub: string
  chainId: string
  account: string
  permission: string
  /** Unix time in seconds. */
  ts: number
}

/** The exact bytes a v2 wallet signs (as sha256) when approving a pairing.
 * Every implementation must build this string byte-for-byte the same way. */
export function approveMessage(p: ApproveProof): string {
  const fields = [p.sid, p.dappPub, p.walletPub, p.chainId, p.account, p.permission, String(p.ts)]
  // A separator inside a field would let a signature made for one set of
  // fields verify for another.
  if (fields.some(f => f.includes('|'))) throw new Error('VexConnect: approval field contains "|"')
  return ['vexconnect-approve-v2', ...fields].join('|')
}

export function approveDigest(p: ApproveProof): Uint8Array {
  return sha256(new TextEncoder().encode(approveMessage(p)))
}

/** Checks on-chain that `publicKey` alone satisfies `account@permission`. */
export type AccountKeyVerifier = (account: string, permission: string, publicKey: string) => Promise<boolean>

/**
 * Default verifier: reads the account from a chain API node
 * (`/v1/chain/get_account`) and accepts the key only if, by itself, it meets
 * the permission's threshold.
 */
export function rpcAccountKeyVerifier(rpcUrl: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): AccountKeyVerifier {
  const base = rpcUrl.replace(/\/+$/, '')
  return async (account, permission, publicKey) => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null
    let res: Response
    try {
      res = await fetchImpl(`${base}/v1/chain/get_account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_name: account }),
        signal: ctrl?.signal,
      })
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!res.ok) return false
    const acc = await res.json() as {
      account_name?: string
      permissions?: { perm_name: string; required_auth: { threshold: number; keys: { key: string; weight: number }[] } }[]
    }
    // Security: both exact matches below are load-bearing. The signed approval
    // names one account and one permission; the key must be on exactly those.
    if (acc.account_name !== account) return false
    const perm = acc.permissions?.find(p => p.perm_name === permission)
    if (!perm) return false
    return perm.required_auth.keys.some(k => k.weight >= perm.required_auth.threshold && samePublicKey(k.key, publicKey))
  }
}
