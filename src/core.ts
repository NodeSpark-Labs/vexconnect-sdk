import { safeAppLink } from './safe.js'
import {
  decryptPayload, encryptPayload, fromBase64Url, toBase64Url,
  generateX25519KeyPair, deriveSessionKey, deriveMasterKeyV2, directionalKeysV2, aadV2,
  type DirectionalKeys, type Envelope, type X25519KeyPair,
} from './crypto.js'
import {
  APPROVE_MAX_SKEW_SEC, VEXANIUM_CHAIN_ID, approveDigest, rpcAccountKeyVerifier, verifyDigest,
  type AccountKeyVerifier,
} from './antelope.js'

// ─── Constants ────────────────────────────────────────────────────────────────

export const VEXCONNECT_RELAY = 'wss://connect.nodespark.org'
const DEFAULT_RELAY_URLS = [VEXCONNECT_RELAY]

/** How long a silent resume waits for the wallet to answer a ping before giving up. */
const RESUME_TIMEOUT_MS = 4_000

/** How often an active session pings the wallet, to catch a silently-dropped
 * connection (idle proxies/NATs, backgrounded mobile browser, etc.) instead
 * of finding out only when a real transaction is sent. */
const KEEPALIVE_INTERVAL_MS = 20_000

/** How long sendTransaction() waits for the wallet's response before giving up -
 * without this, a wallet that never replies (crashed, bug, user never acts on
 * the approval dialog) leaves the caller's promise pending forever. */
const TRANSACTION_TIMEOUT_MS = 120_000

/** Max age of a persisted session before it's treated as expired, regardless
 * of whether the wallet would still answer a resume ping - mirrors
 * WalletConnect's session TTL (they use 7 days). Bounds how long a stored
 * key/approval stays valid on disk instead of trusting it forever. */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Reconnect backoff: 1s, 2s, 4s, 8s, 16s, capped, then give up and tell the
 * app the session is gone (rather than retrying forever in the background
 * while the UI silently shows a stale "connected" state). */
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS  = 16_000
const RECONNECT_MAX_ATTEMPTS  = 5

/** With an account check configured, a v1 approval is held this long so a
 * signed v2 approval from the real wallet can arrive and take precedence. */
const V1_GRACE_MS = 3_000

/** Max on-chain checks of v2 approvals running at once during one pairing;
 * further approvals wait in line (up to MAX_VERIFY_QUEUE) instead of being dropped. */
const MAX_PARALLEL_VERIFY = 4
const MAX_VERIFY_QUEUE = 64

/** Antelope account/permission name, and a base64url X25519 public key. */
const NAME_RE = /^[a-z1-5.]{1,13}$/
const X25519_PUB_RE = /^[A-Za-z0-9_-]{43}$/

// ─── Session persistence ───────────────────────────────────────────────────────
// Mirrors WalletConnect's pairing persistence: save the topic/key/session so a
// page reload can resume without re-scanning a QR, as long as the wallet is
// still around to answer the ping. One active session per browser/origin —
// matches how a dApp typically has a single "connected wallet" at a time.

const STORAGE_KEY = 'vexconnect:session'
const hasStorage = typeof localStorage !== 'undefined'

interface PersistedSession {
  sid: string
  /** The ECDH-derived AES key, not a keypair — resume reuses it directly
   * rather than re-running the handshake, same as WalletConnect (a reconnect
   * re-opens transport, it doesn't re-derive the session key). */
  sessionKeyB64Url: string
  session: VexSession
  approvedAt: number
  walletDeepLink?: string
  walletName?: string
  /** Absent in sessions stored by SDK versions before 1.1.0 (= protocol 1). */
  protocol?: 1 | 2
  /** v2 only: highest message sequence number accepted from the wallet. */
  lastRecvSeq?: number
  /** v2 only: last sequence number sent to the wallet. */
  lastSendSeq?: number
}

function loadPersisted(): PersistedSession | null {
  if (!hasStorage) return null
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as PersistedSession
    if (Date.now() - p.approvedAt > SESSION_TTL_MS) {
      localStorage.removeItem(STORAGE_KEY)
      return null
    }
    return p
  } catch {
    return null
  }
}

function savePersisted(p: PersistedSession) {
  if (hasStorage) localStorage.setItem(STORAGE_KEY, JSON.stringify(p))
}

function clearPersisted() {
  if (hasStorage) localStorage.removeItem(STORAGE_KEY)
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface VexConnectOptions {
  dappName: string
  dappUrl: string
  dappIcon?: string
  /** Session connect timeout ms. Default: 300 000 */
  connectTimeoutMs?: number
  /** Chain the wallet must sign its approval for (protocol v2). Default: Vexanium mainnet. */
  chainId?: string
  /**
   * Accept only wallets that speak protocol v2 (signed approval proving the
   * account). Default false while wallets update; requires `rpcUrl` or
   * `verifyAccountKey`.
   */
  requireV2?: boolean
  /** Chain API node used by the default on-chain account check of a v2 approval. */
  rpcUrl?: string
  /** Custom on-chain check that `publicKey` alone satisfies `account@permission`. Overrides `rpcUrl`. */
  verifyAccountKey?: AccountKeyVerifier
}

export interface VexSession {
  sessionId: string
  account: string
  publicKey: string
  /** Permission the wallet signed with (protocol v2). */
  permission?: string
  /** Protocol the wallet answered with. 1 = legacy wallet, account not proven. */
  protocol?: 1 | 2
  /**
   * True only for a v2 session whose signed approval was checked against the
   * account's on-chain keys. When false, `account`/`publicKey` are the
   * wallet's claim: do not use them for login or authorization.
   */
  accountVerified?: boolean
}

export interface AntelopeAction {
  /** Contract account, e.g. "eosio.token" or "vexcore" */
  account: string
  /** Action name, e.g. "transfer" or "deposit" */
  name: string
  authorization: { actor: string; permission: string }[]
  /** Plain JSON action data — the wallet resolves it against the live ABI. */
  data: Record<string, unknown>
}

export interface TransactionRequest {
  actions: AntelopeAction[]
}

export interface TransactionResult {
  txId: string
  blockNum: number
}

interface RelayMsg {
  type: string
  topic?: string
  payload?: Record<string, unknown>
}

/** Wire shape actually sent to the relay — payload is ciphertext, never plain.
 * `pub` carries the wallet's ephemeral X25519 public key on the one message
 * that establishes the session key (session_approve) - a public key isn't
 * secret, so it travels in the clear alongside the (still-encryptable-only-
 * after-this-arrives) payload. */
interface RelayWireMsg {
  type: string
  topic?: string
  payload?: Envelope
  pub?: string
  /** 2 on every protocol v2 message; absent in v1. */
  v?: number
}

interface ResolvedOptions {
  dappName: string
  dappUrl: string
  dappIcon: string
  connectTimeoutMs: number
  chainId: string
  requireV2: boolean
}

interface ResumeState {
  sid: string
  sessionKey: Uint8Array
  session: VexSession
  protocol?: 1 | 2
  lastRecvSeq?: number
  lastSendSeq?: number
}

// ─── VexConnect core class ────────────────────────────────────────────────────

export class VexConnect {
  private readonly sid: string
  private readonly opts: ResolvedOptions
  private readonly verifyAccountKey: AccountKeyVerifier | null
  /** Own X25519 keypair — only generated for a fresh pairing. Resume skips
   * ECDH entirely and reuses the already-derived session key. */
  private readonly keyPair: X25519KeyPair | null
  /** AES-256 key. Null until the ECDH handshake completes (fresh pairing);
   * pre-populated immediately when constructed via tryResume(). */
  private sessionKey: Uint8Array | null
  /** Protocol of the established session (1 until a v2 approval is accepted). */
  private protocol: 1 | 2 = 1
  /** v2 only: per-direction keys derived from the master session key. */
  private keysV2: DirectionalKeys | null = null
  private lastRecvSeq = 0
  private lastSendSeq = 0
  /** v2 only: nonce of the ping a pong must answer. */
  private pingNonce: string | null = null
  /** Incoming messages are handled one at a time, in arrival order. */
  private msgQueue: Promise<unknown> = Promise.resolve()
  /** Set once the pairing ended (approved elsewhere, timed out, cleaned up). */
  private pairingClosed = false
  /** A v2 approval with a valid signature arrived during this pairing. */
  private v2ApproveSeen = false
  private verifying = 0
  private verifyWaiters: Array<() => void> = []
  /** A v2 approval with a valid signature failed the on-chain account check. */
  private verifyFailed = false
  /** Set only when constructed via tryResume() — the session to confirm, not yet trusted. */
  private readonly resumeCandidate: VexSession | null

  private ws: WebSocket | null = null
  private session: VexSession | null = null
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null

  private relayIndex = 0
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null

  private connectResolve: ((s: VexSession) => void) | null = null
  private connectReject:  ((e: Error) => void) | null = null
  private pongResolve: (() => void) | null = null
  private pending = new Map<string, {
    resolve: (r: TransactionResult) => void
    reject:  (e: Error) => void
  }>()

  private walletDeepLink: string | null = null
  private walletName: string | null = null

  private disconnectHandlers: Array<() => void> = []
  private errorHandlers:      Array<(e: Error) => void> = []
  private legacyWalletHandlers: Array<() => void> = []
  private legacyWalletSeen = false

  constructor(opts: VexConnectOptions, resume?: ResumeState) {
    this.sid             = resume?.sid ?? crypto.randomUUID()
    this.resumeCandidate = resume?.session ?? null
    this.keyPair         = resume ? null : generateX25519KeyPair()
    this.sessionKey      = resume?.sessionKey ?? null
    this.opts = {
      dappName: opts.dappName,
      dappUrl:  opts.dappUrl,
      dappIcon: opts.dappIcon ?? '',
      connectTimeoutMs: opts.connectTimeoutMs ?? 300_000,
      chainId: opts.chainId ?? VEXANIUM_CHAIN_ID,
      requireV2: opts.requireV2 ?? false,
    }
    this.verifyAccountKey = opts.verifyAccountKey ?? (opts.rpcUrl ? rpcAccountKeyVerifier(opts.rpcUrl) : null)
    if (this.opts.requireV2 && !this.verifyAccountKey)
      throw new Error('VexConnect: requireV2 needs rpcUrl or verifyAccountKey to check the wallet account on-chain')
    if (resume?.protocol === 2) {
      this.protocol    = 2
      this.keysV2      = directionalKeysV2(resume.sessionKey)
      this.lastRecvSeq = resume.lastRecvSeq ?? 0
      this.lastSendSeq = resume.lastSendSeq ?? 0
    }

    // Mobile browsers suspend/kill the WS while the tab is backgrounded (e.g.
    // the user switches to the wallet app to approve something) and drop the
    // TCP connection on a wifi/cellular handoff. Catch both by re-attempting
    // once the tab is foregrounded or the network comes back, instead of
    // leaving the session dead until the user manually reloads the page.
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.reconnectIfNeeded())
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.reconnectIfNeeded()
      })
    }
  }

  private get currentRelayUrl(): string {
    return DEFAULT_RELAY_URLS[this.relayIndex % DEFAULT_RELAY_URLS.length]
  }

  private reconnectIfNeeded() {
    if (!this.session || this.ws?.readyState === WebSocket.OPEN) return
    // A real-world signal (network back, tab visible) just fired - worth a
    // fresh attempt cycle even if the backoff series had already given up.
    this.reconnectAttempt = 0
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    this.scheduleReconnect()
  }

  /** Exponential backoff (1s/2s/4s/8s/16s). Gives up and fires disconnectHandlers only
   * after RECONNECT_MAX_ATTEMPTS - a brief blip shouldn't kick the user back
   * to the connect screen, but a genuinely dead wallet/network should. */
  private scheduleReconnect() {
    if (!this.session || this.reconnectTimer) return
    if (this.reconnectAttempt >= RECONNECT_MAX_ATTEMPTS) {
      this.reconnectAttempt = 0
      this.disconnectHandlers.forEach(fn => fn())
      return
    }
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_DELAY_MS)
    this.reconnectAttempt++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.session) return
      this.relayIndex++
      this.attemptResume(this.session).catch(() => this.scheduleReconnect())
    }, delay)
  }

  /**
   * Reconstructs a VexConnect from a previously-approved session saved in
   * localStorage (mirrors WalletConnect's pairing persistence), if any.
   * Returns null immediately if nothing's saved — no network attempt made.
   * Call connect() on the result to confirm the wallet is still reachable;
   * it resolves fast (a ping/pong round trip) instead of waiting for a fresh
   * approval, or rejects if the wallet's gone, so the caller can fall back to
   * a normal openVexConnectModal() pairing.
   */
  static tryResume(opts: VexConnectOptions): VexConnect | null {
    const p = loadPersisted()
    if (!p) return null
    let sessionKey: Uint8Array
    try {
      sessionKey = fromBase64Url(p.sessionKeyB64Url)
    } catch {
      clearPersisted()
      return null
    }
    const protocol = p.protocol ?? 1
    if (opts.requireV2 && (protocol !== 2 || !p.session.accountVerified)) {
      clearPersisted()
      return null
    }
    const vc = new VexConnect(opts, {
      sid: p.sid, sessionKey, session: p.session,
      protocol, lastRecvSeq: p.lastRecvSeq, lastSendSeq: p.lastSendSeq,
    })
    if (p.walletDeepLink || p.walletName) {
      vc.setWalletInfo(p.walletDeepLink ?? null, p.walletName ?? null)
    }
    return vc
  }

  // ── URI ───────────────────────────────────────────────────────────────────

  /**
   * Returns the vexconnect:// pairing URI. Encode as QR for the wallet to scan.
   * Carries the dApp's X25519 *public* key only — never a secret. The wallet
   * generates its own ephemeral keypair on approval and the two sides derive
   * a shared AES key via ECDH (mirrors WalletConnect v2's session key
   * derivation), so a leaked/logged QR or URI is useless on its own: it
   * takes the wallet's ephemeral private key too, which never leaves the
   * wallet and is discarded once the session key is derived.
   */
  getUri(): string {
    if (!this.keyPair) throw new Error('VexConnect: getUri() is only valid for a fresh pairing, not a resumed session')
    const p = new URLSearchParams({
      sid:   this.sid,
      relay: this.currentRelayUrl,
      name:  this.opts.dappName,
      url:   this.opts.dappUrl,
      pub:   toBase64Url(this.keyPair.publicKey),
      v:     '2',
      chain: this.opts.chainId,
    })
    if (this.opts.dappIcon) p.set('icon', this.opts.dappIcon)
    return `vexconnect://wc?${p}`
  }

  /** Called by the modal after pairing to store which wallet was selected.
   * Persisted so deep link still works after a page-reload resume. */
  setWalletInfo(deepLink: string | null, name: string | null) {
    // Only https or app-scheme links: this value is later used for navigation.
    deepLink = safeAppLink(deepLink) ?? null
    this.walletDeepLink = deepLink
    this.walletName     = name
    const p = loadPersisted()
    if (p) savePersisted({
      ...p,
      walletDeepLink: deepLink ?? undefined,
      walletName:     name     ?? undefined,
    })
  }

  // ── Events ────────────────────────────────────────────────────────────────

  on(event: 'disconnect', fn: () => void): this
  on(event: 'error', fn: (e: Error) => void): this
  /**
   * Fired once per pairing when `requireV2` is on and a protocol v1 wallet
   * approves. The approval is ignored and pairing keeps waiting. Unauthenticated
   * hint only: use it to ask the user to update their wallet app.
   */
  on(event: 'legacyWallet', fn: () => void): this
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, fn: (...a: any[]) => void): this {
    if (event === 'disconnect') this.disconnectHandlers.push(fn as () => void)
    if (event === 'error')      this.errorHandlers.push(fn as (e: Error) => void)
    if (event === 'legacyWallet') this.legacyWalletHandlers.push(fn as () => void)
    return this
  }

  // ── Connection ────────────────────────────────────────────────────────────

  connect(): Promise<VexSession> {
    return this.resumeCandidate ? this.attemptResume(this.resumeCandidate) : this.attemptFreshPair()
  }

  private attemptFreshPair(): Promise<VexSession> {
    return new Promise<VexSession>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject  = reject

      if (this.pairingClosed) {
        reject(new Error('VexConnect: this pairing has ended; create a new VexConnect to pair again'))
        return
      }
      const timer = setTimeout(() => {
        this.cleanup()
        reject(new Error(this.verifyFailed
          ? 'VexConnect: the wallet approval could not be verified on-chain'
          : 'VexConnect: timed out waiting for wallet approval'))
      }, this.opts.connectTimeoutMs)

      try {
        this.ws = new WebSocket(this.currentRelayUrl)
      } catch (e) {
        clearTimeout(timer)
        reject(new Error(`VexConnect: cannot open WebSocket — ${(e as Error).message}`))
        return
      }

      this.ws.addEventListener('open', () => {
        void this.send({ type: 'subscribe', topic: this.sid })
      })

      this.ws.addEventListener('message', (ev: MessageEvent<string>) => {
        void this.handleMsg(ev.data)
      })

      this.ws.addEventListener('error', () => {
        clearTimeout(timer)
        const err = new Error('VexConnect: WebSocket error')
        this.errorHandlers.forEach(fn => fn(err))
        reject(err)
      })

      this.ws.addEventListener('close', () => {
        clearTimeout(timer)
        this.stopKeepalive()
        if (this.session) {
          // Connection dropped mid-session (not a rejection/never-approved) -
          // let the backoff reconnect loop handle it instead of declaring the
          // session dead on the very first blip.
          this.scheduleReconnect()
        } else {
          reject(new Error('VexConnect: connection closed before approval'))
        }
      })
    })
  }

  /** Confirms a saved session is still live by pinging the wallet on its topic. */
  private attemptResume(candidate: VexSession): Promise<VexSession> {
    return new Promise<VexSession>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pongResolve = null
        this.cleanup()
        clearPersisted()
        reject(new Error('VexConnect: resume failed — no response from wallet'))
      }, RESUME_TIMEOUT_MS)

      try {
        this.ws = new WebSocket(this.currentRelayUrl)
      } catch (e) {
        clearTimeout(timer)
        reject(new Error(`VexConnect: cannot open WebSocket — ${(e as Error).message}`))
        return
      }

      this.ws.addEventListener('open', () => {
        void this.send({ type: 'subscribe', topic: this.sid })
        void this.sendPing()
      })

      this.ws.addEventListener('message', (ev: MessageEvent<string>) => {
        void this.handleMsg(ev.data)
      })

      this.ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('VexConnect: WebSocket error during resume'))
      })

      this.ws.addEventListener('close', () => {
        clearTimeout(timer)
        this.stopKeepalive()
        this.scheduleReconnect()
      })

      this.pongResolve = () => {
        clearTimeout(timer)
        this.pongResolve = null
        this.session = candidate
        this.reconnectAttempt = 0
        this.startKeepalive()
        resolve(candidate)
      }
    })
  }

  // ── Transaction ───────────────────────────────────────────────────────────

  sendTransaction(req: TransactionRequest): Promise<TransactionResult> {
    if (!this.session || !this.ws || this.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error('VexConnect: no active session'))

    // Bring wallet app to foreground — mobile only, desktop browsers don't have the app.
    const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    if (isMobile && this.walletDeepLink) {
      window.location.href = this.walletDeepLink
    }

    const requestId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(
          `VexConnect: no response from wallet after ${TRANSACTION_TIMEOUT_MS / 1000}s — the wallet may not have handled the request, or the transaction may still be processing.`
        ))
      }, TRANSACTION_TIMEOUT_MS)

      this.pending.set(requestId, {
        resolve: (r) => { clearTimeout(timer); resolve(r) },
        reject:  (e) => { clearTimeout(timer); reject(e) },
      })
      void this.send({
        type: 'request',
        topic: this.sid,
        payload: { requestId, actions: req.actions },
      })
    })
  }

  // ── Disconnect ────────────────────────────────────────────────────────────

  disconnect() {
    if (this.pairingClosed) return
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    // Seal the last frame using the current session, then detach immediately.
    // Only the transport close waits for the send. Callers need not await disconnect().
    const finalSend = this.ws?.readyState === WebSocket.OPEN && this.sessionKey
      ? this.send({ type: 'session_delete', topic: this.sid, payload: {} })
      : undefined
    this.session = null
    clearPersisted()
    this.cleanup(finalSend)
    this.disconnectHandlers.forEach(fn => fn())
  }

  // ── Getters ───────────────────────────────────────────────────────────────

  get currentSession() { return this.session }
  get isConnected()    { return !!this.session && this.ws?.readyState === WebSocket.OPEN }

  // ── Private ───────────────────────────────────────────────────────────────

  private async send(msg: RelayMsg) {
    const ws = this.ws
    if (ws?.readyState !== WebSocket.OPEN) return
    const wire: RelayWireMsg = { type: msg.type, topic: msg.topic }
    if (msg.payload) {
      // Only 'subscribe' (no payload) can be sent before the ECDH handshake
      // resolves this - every payload-bearing send happens after a session
      // exists, by which point sessionKey is always set.
      if (!this.sessionKey) return
      if (this.protocol === 2 && this.keysV2) {
        const payload = { ...msg.payload, seq: this.nextSendSeq() }
        wire.v = 2
        wire.payload = await encryptPayload(this.keysV2.d2w, JSON.stringify(payload), aadV2(msg.type, this.sid))
      } else {
        wire.payload = await encryptPayload(this.sessionKey, JSON.stringify(msg.payload))
      }
    }
    // Do not send an in-flight request after disconnect or on a replaced socket.
    if (ws !== this.ws && msg.type !== 'session_delete') return
    if (ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify(wire))
  }

  /** v1: bare ping (wallets answer any ping). v2: encrypted ping whose nonce
   * the wallet must echo inside an encrypted pong. */
  private sendPing() {
    if (this.protocol === 2) {
      this.pingNonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
      return this.send({ type: 'ping', topic: this.sid, payload: { nonce: this.pingNonce } })
    }
    return this.send({ type: 'ping', topic: this.sid })
  }

  /** Strictly increasing and clock-based, so a peer that restarted without
   * stored counters still sends numbers above everything it sent before. */
  private nextSendSeq(): number {
    this.lastSendSeq = Math.max(this.lastSendSeq + 1, Date.now())
    this.persistSeq()
    return this.lastSendSeq
  }

  private persistSeq() {
    if (this.protocol !== 2 || !this.session) return
    const p = loadPersisted()
    if (p && p.sid === this.sid) savePersisted({ ...p, lastRecvSeq: this.lastRecvSeq, lastSendSeq: this.lastSendSeq })
  }

  /**
   * Messages are handled one at a time in arrival order, so the seq replay
   * guard sees them in order. Slow work of a pairing (the on-chain account
   * check, the v1 grace delay) runs outside the queue so it cannot hold up
   * other answers; the returned promise also waits for it.
   */
  private handleMsg(raw: string): Promise<void> {
    const step = this.msgQueue.then(() => this.handleMsgSerial(raw))
    this.msgQueue = step.catch(() => undefined)
    return step.then((after) => after?.done)
  }

  /** Runs `fn` after everything already queued. */
  private enqueue(fn: () => unknown): Promise<void> {
    const step = this.msgQueue.then(fn)
    this.msgQueue = step.catch(() => undefined)
    return step.then(() => undefined, () => undefined)
  }

  private async handleMsgSerial(raw: string): Promise<{ done: Promise<void> } | void> {
    if (this.pairingClosed) return
    let wire: RelayWireMsg
    try { wire = JSON.parse(raw) } catch { return }
    if (!wire || typeof wire !== 'object' || typeof wire.type !== 'string') return

    if (!this.sessionKey) {
      // Fresh pairing: only the wallet's answer can establish the session key.
      if (this.pairingClosed || typeof wire.pub !== 'string' || !this.keyPair) return
      if (wire.type !== 'session_approve' && wire.type !== 'session_reject') return
      if (wire.v === 2) return this.handlePairingV2(wire)
      if (this.opts.requireV2 || this.v2ApproveSeen) {
        if (this.opts.requireV2 && !this.v2ApproveSeen && !this.legacyWalletSeen && wire.type === 'session_approve') {
          this.legacyWalletSeen = true
          this.legacyWalletHandlers.forEach(fn => { try { fn() } catch (e) { console.error('VexConnect: legacyWallet handler failed', e) } })
        }
        return
      }
      let key: Uint8Array
      try {
        key = deriveSessionKey(this.keyPair.secretKey, fromBase64Url(wire.pub))
      } catch { return }
      if (!this.verifyAccountKey) return this.handleV1(wire, key, true)
      // The dApp can verify accounts, so prefer a v2 wallet: anyone who saw
      // the QR code can send a v1 approval, which proves nothing.
      const done = new Promise<void>((resolve) => setTimeout(() => {
        void this.enqueue(() => {
          if (this.v2ApproveSeen || this.sessionKey || this.pairingClosed) return
          return this.handleV1(wire, key, true)
        }).then(resolve)
      }, V1_GRACE_MS))
      return { done }
    }
    if (this.protocol === 2) return this.handleSessionV2(wire)
    return this.handleV1(wire, this.sessionKey, false)
  }

  /** Decrypts a v2 envelope received from the wallet. Returns the payload
   * object only if it opens with the wallet->dApp key and its routing fields
   * (type, topic) match the ones it was sealed with. */
  private async openV2(wire: RelayWireMsg, w2d: Uint8Array): Promise<Record<string, unknown> | null> {
    if (wire.v !== 2 || wire.topic !== this.sid || !wire.payload) return null
    try {
      const parsed: unknown = JSON.parse(await decryptPayload(w2d, wire.payload, aadV2(wire.type, this.sid)))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const p = parsed as Record<string, unknown>
      if (typeof p.seq !== 'number' || !Number.isSafeInteger(p.seq) || p.seq <= 0) return null
      return p
    } catch {
      return null
    }
  }

  private async handlePairingV2(wire: RelayWireMsg): Promise<{ done: Promise<void> } | void> {
    if (!this.keyPair || typeof wire.pub !== 'string' || !X25519_PUB_RE.test(wire.pub)) return
    let master: Uint8Array
    try {
      master = deriveMasterKeyV2(this.keyPair.secretKey, fromBase64Url(wire.pub), this.sid)
    } catch { return }
    const keys = directionalKeysV2(master)
    const payload = await this.openV2(wire, keys.w2d)
    if (!payload || this.sessionKey || this.session) return

    if (wire.type === 'session_reject') {
      if (typeof payload.reason !== 'string') return
      this.connectReject?.(new Error(`VexConnect: ${payload.reason}`))
      this.connectResolve = this.connectReject = null
      this.cleanup()
      return
    }

    // session_approve: the wallet proves it holds a key of the account it
    // names by signing the pairing (both public keys, session id, chain).
    const { account, permission, publicKey, sig, ts } = payload
    if (typeof account !== 'string' || typeof permission !== 'string' || typeof publicKey !== 'string' ||
        typeof sig !== 'string' || typeof ts !== 'number' || !Number.isSafeInteger(ts)) return
    // Names are checked before they enter the '|'-joined signed message, so
    // no field can carry a separator and shift the others.
    if (!NAME_RE.test(account) || !NAME_RE.test(permission)) return
    if (Math.abs(Date.now() / 1000 - ts) > APPROVE_MAX_SKEW_SEC) return
    const digest = approveDigest({
      sid: this.sid, dappPub: toBase64Url(this.keyPair.publicKey), walletPub: wire.pub,
      chainId: this.opts.chainId, account, permission, ts,
    })
    if (!verifyDigest(digest, sig, publicKey)) return

    this.v2ApproveSeen = true
    const accept = (accountVerified: boolean) => {
      if (this.pairingClosed || this.sessionKey || this.session) return
      this.sessionKey  = master
      this.keysV2      = keys
      this.protocol    = 2
      this.lastRecvSeq = payload.seq as number
      this.session = { sessionId: this.sid, account, publicKey, permission, protocol: 2, accountVerified }
      savePersisted({
        sid: this.sid,
        sessionKeyB64Url: toBase64Url(master),
        session: this.session,
        approvedAt: Date.now(),
        protocol: 2,
        lastRecvSeq: this.lastRecvSeq,
        lastSendSeq: this.lastSendSeq,
      })
      this.startKeepalive()
      this.connectResolve?.(this.session)
      this.connectResolve = this.connectReject = null
    }
    const verify = this.verifyAccountKey
    if (!verify) { accept(false); return }

    // The on-chain check runs outside the message queue. At most
    // MAX_PARALLEL_VERIFY run at once so a burst of forged approvals cannot
    // flood the RPC node from this page; the rest wait their turn rather than
    // being dropped, so forged approvals cannot crowd out the real one.
    if (this.verifyWaiters.length >= MAX_VERIFY_QUEUE) return
    const done = (async () => {
      await this.acquireVerifySlot()
      let ok = false
      try {
        if (this.pairingClosed || this.session) return
        ok = await verify(account, permission, publicKey)
      } catch {
        ok = false
      } finally {
        this.releaseVerifySlot()
      }
      // Unverified approvals are dropped without showing anything from the
      // message; the timeout then reports that verification failed.
      if (ok) await this.enqueue(() => accept(true))
      else this.verifyFailed = true
    })()
    return { done }
  }

  private acquireVerifySlot(): Promise<void> {
    if (this.verifying < MAX_PARALLEL_VERIFY) {
      this.verifying++
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => this.verifyWaiters.push(resolve))
  }

  /** Hands the slot straight to the next waiter, if any. */
  private releaseVerifySlot() {
    const next = this.verifyWaiters.shift()
    if (next) next()
    else this.verifying--
  }

  private async handleSessionV2(wire: RelayWireMsg) {
    if (!this.keysV2) return
    const payload = await this.openV2(wire, this.keysV2.w2d)
    if (!payload || this.pairingClosed) return
    // Replay guard: every wallet message must carry a higher seq than the last one accepted.
    const seq = payload.seq as number
    if (seq <= this.lastRecvSeq) return
    this.lastRecvSeq = seq
    this.persistSeq()

    if (wire.type === 'response') {
      this.handleResponse(payload)
    } else if (wire.type === 'pong') {
      if (!this.pingNonce || payload.nonce !== this.pingNonce) return
      this.pingNonce = null
      this.pongResolve?.()
    } else if (wire.type === 'session_delete') {
      this.endSession()
    }
  }

  private handleResponse(payload: Record<string, unknown>) {
    // A response carries exactly one of txId or error. The dApp's own
    // request envelope (with actions) resent as a response would otherwise
    // resolve the pending request as a success before the user has signed.
    const rid = payload.requestId
    if (typeof rid !== 'string' || 'actions' in payload) return
    const ok  = typeof payload.txId === 'string' && payload.txId.length > 0
    const err = typeof payload.error === 'string'
    if (ok === err) return
    const p = this.pending.get(rid)
    if (!p) return
    this.pending.delete(rid)
    if (err) p.reject(new Error(payload.error as string))
    else p.resolve({
      txId: payload.txId as string,
      blockNum: typeof payload.blockNum === 'number' ? payload.blockNum : 0,
    })
  }

  private endSession() {
    this.session = null
    clearPersisted()
    this.cleanup()
    this.disconnectHandlers.forEach(fn => fn())
  }

  /** Protocol v1 (wallets on SDK < 1.1.0). One key for both directions and
   * no binding of type/topic to the ciphertext, so each type accepts only the
   * payload shape it really carries. */
  private async handleV1(wire: RelayWireMsg, key: Uint8Array, pairingKey: boolean) {
    const type = wire.type

    // A payload that does not decrypt with the session key, or is not a JSON
    // object, did not come from the wallet: drop the message.
    let payload: Record<string, unknown> | undefined
    if (wire.payload) {
      try {
        const parsed: unknown = JSON.parse(await decryptPayload(key, wire.payload))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        payload = parsed as Record<string, unknown>
      } catch { return }
    }

    // Pairing answers count only while pairing (which also stops a replayed
    // approve from renewing a stored session).
    if (this.pairingClosed) return
    if (type === 'session_approve' || type === 'session_reject') {
      if (!pairingKey || this.session) return
    }
    if (type === 'session_approve' &&
        (typeof payload?.account !== 'string' || typeof payload?.publicKey !== 'string')) return
    if (type === 'session_reject' &&
        (!payload || 'account' in payload || typeof payload.reason !== 'string')) return
    if (type === 'session_delete' && (!payload || Object.keys(payload).length !== 0)) return

    if (pairingKey) {
      if (!payload) return
      this.sessionKey ??= key
      if (this.sessionKey !== key) return // another wallet message won the race
    }

    if (type === 'session_approve') {
      const account   = payload?.account   as string | undefined
      const publicKey = payload?.publicKey as string | undefined
      if (!account || !publicKey) return
      this.protocol = 1
      this.session = { sessionId: this.sid, account, publicKey, protocol: 1, accountVerified: false }
      savePersisted({
        sid: this.sid,
        sessionKeyB64Url: toBase64Url(key),
        session: this.session,
        approvedAt: Date.now(),
        protocol: 1,
      })
      this.startKeepalive()
      this.connectResolve?.(this.session)
      this.connectResolve = this.connectReject = null
    }

    else if (type === 'session_reject') {
      // Only a reject the wallet encrypted counts; a bare one can be sent by
      // anyone who knows the topic.
      if (!payload) return
      const err = new Error(`VexConnect: ${payload?.reason ?? 'wallet rejected'}`)
      this.connectReject?.(err)
      this.connectResolve = this.connectReject = null
      this.cleanup()
    }

    else if (type === 'response') {
      if (payload) this.handleResponse(payload)
    }

    else if (type === 'pong') {
      // v1 wallets send pong without a payload, so it cannot be authenticated.
      this.pongResolve?.()
    }

    else if (type === 'session_delete') {
      // Only a delete the wallet encrypted ends the session; a bare one can be
      // sent by anyone who knows the topic.
      if (!payload) return
      this.endSession()
    }
  }

  /** Periodic ping while a session is active, so a silently-dropped connection
   * (idle proxy/NAT timeout, backgrounded mobile browser) surfaces as a
   * disconnect instead of a confusing failure on the next real request. */
  private startKeepalive() {
    this.stopKeepalive()
    this.keepaliveTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) void this.sendPing()
    }, KEEPALIVE_INTERVAL_MS)
  }

  private stopKeepalive() {
    if (this.keepaliveTimer !== null) clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = null
  }

  private cleanup(finalSend?: Promise<void>) {
    this.pairingClosed = true
    this.stopKeepalive()
    const socket = this.ws
    this.ws = null
    if (socket) {
      let closed = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const close = () => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        try { socket.close() } catch { /* already closed */ }
      }
      if (finalSend) {
        timer = setTimeout(close, 2000)
        void finalSend.then(close, close)
      } else close()
    }
    this.pending.forEach(({ reject }) => reject(new Error('VexConnect: session ended')))
    this.pending.clear()
  }
}
