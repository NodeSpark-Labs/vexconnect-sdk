// Protocol v2 checks, offline: a simulated wallet signs its approval with an
// Antelope K1 key, and each v2 protection (account proof, chain/session
// binding, AAD, per-direction keys, replay guard, ping nonce) is attacked.
import assert from 'node:assert/strict'
import { secp256k1 } from '@noble/curves/secp256k1.js'

const store = new Map()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
})

const { VexConnect, VEXANIUM_CHAIN_ID, rpcAccountKeyVerifier } = await import('./dist/esm/index.js')
const {
  generateX25519KeyPair, deriveMasterKeyV2, directionalKeysV2, aadV2,
  encryptPayload, decryptPayload, deriveSessionKey, toBase64Url, fromBase64Url,
} = await import('./dist/esm/crypto.js')
const {
  approveDigest, formatPublicKey, formatSignature, parsePublicKey, samePublicKey, base58Decode, verifyDigest,
} = await import('./dist/esm/antelope.js')

const msg = (o) => JSON.stringify(o)
const now = () => Math.floor(Date.now() / 1000)

// ── Antelope formats: well-known EOSIO development key pair ─────────────────
{
  const wif = base58Decode('5KQwrPbwdL6PhXujxW37FSSQZ1JiwsST4cqQzDeyXtP79zkvFD3')
  const priv = wif.subarray(1, 33)
  const pub = secp256k1.getPublicKey(priv, true)
  const legacy = 'EOS6MRyAjQq8ud7hVNYcfnVPJqcVpscN5So8BhtHuGYqET5GDW5CV'
  assert.ok(parsePublicKey(legacy), 'legacy key parses')
  assert.ok(samePublicKey(legacy, formatPublicKey(pub)), 'PUB_K1 and legacy forms are the same key')
  assert.equal(parsePublicKey(legacy.slice(0, -1) + 'W'), null, 'bad checksum rejected')
  assert.equal(parsePublicKey('PUB_R1_' + legacy.slice(3)), null, 'non-K1 rejected')
}

function signer(priv) {
  return (digest) => {
    const s = secp256k1.sign(digest, priv, { prehash: false, format: 'recovered' })
    // noble 'recovered' = recId | r | s; Antelope = (27 + 4 + recId) | r | s
    const out = new Uint8Array(65)
    out[0] = 31 + s[0]
    out.set(s.subarray(1), 1)
    return formatSignature(out)
  }
}

const accountPriv = secp256k1.utils.randomSecretKey()
const accountPub = formatPublicKey(secp256k1.getPublicKey(accountPriv, true))
const onChain = { alice: { active: accountPub } }
const verifier = async (account, permission, publicKey) =>
  !!onChain[account]?.[permission] && samePublicKey(onChain[account][permission], publicKey)

function dapp(extra = {}) {
  store.clear()
  const vc = new VexConnect({ dappName: 'T', dappUrl: 'https://d.example', verifyAccountKey: verifier, ...extra })
  const uri = new URL(vc.getUri().replace('vexconnect://', 'https://'))
  const state = { approved: null, rejected: null, errors: [], disconnected: 0, sent: [] }
  vc.connectResolve = (s) => { state.approved = s }
  vc.connectReject = (e) => { state.rejected = e }
  vc.on('error', (e) => state.errors.push(e.message))
  vc.on('disconnect', () => { state.disconnected++ })
  vc.ws = { readyState: 1, send: (s) => state.sent.push(JSON.parse(s)), close() {} }
  return {
    vc, state,
    sid: uri.searchParams.get('sid'),
    dappPubB64: uri.searchParams.get('pub'),
    chain: uri.searchParams.get('chain'),
    v: uri.searchParams.get('v'),
  }
}

let walletSeq = 0
const nextSeq = () => (walletSeq = Math.max(walletSeq + 1, Date.now()))

function wallet(d) {
  const kp = generateX25519KeyPair()
  const pub = toBase64Url(kp.publicKey)
  const master = deriveMasterKeyV2(kp.secretKey, fromBase64Url(d.dappPubB64), d.sid)
  const keys = directionalKeysV2(master)
  const seal = (type, payload, key = keys.w2d, topic = d.sid) =>
    encryptPayload(key, JSON.stringify({ ...payload, seq: payload.seq ?? nextSeq() }), aadV2(type, topic))
  return {
    pub, keys,
    async approve({ account = 'alice', permission = 'active', priv = accountPriv, ts = now(), chainId = d.chain, sid = d.sid, dappPub = d.dappPubB64 } = {}) {
      const publicKey = formatPublicKey(secp256k1.getPublicKey(priv, true))
      const sig = signer(priv)(approveDigest({ sid, dappPub, walletPub: pub, chainId, account, permission, ts }))
      return msg({ type: 'session_approve', topic: d.sid, v: 2, pub,
        payload: await seal('session_approve', { v: 2, account, permission, publicKey, sig, ts }) })
    },
    async send(type, payload, opts = {}) {
      return msg({ type, topic: d.sid, v: 2, payload: await seal(type, payload, opts.key, opts.topic) })
    },
    seal,
  }
}

// 1. URI advertises v2 and the chain.
{
  const d = dapp()
  assert.equal(d.v, '2')
  assert.equal(d.chain, VEXANIUM_CHAIN_ID)
  console.log('PASS: pairing URI carries v=2 and chain id')
}

// 2. Genuine v2 wallet pairs and the account is verified.
{
  const d = dapp()
  const w = wallet(d)
  await d.vc.handleMsg(await w.approve())
  assert.deepEqual(d.state.approved, {
    sessionId: d.sid, account: 'alice', publicKey: accountPub, permission: 'active', protocol: 2, accountVerified: true,
  })
  const p = JSON.parse(store.get('vexconnect:session'))
  assert.equal(p.protocol, 2)
  console.log('PASS: v2 wallet pairs with a signed, on-chain verified approval')
}

// 3. Impersonator (saw the QR) signs with its own key and claims alice: rejected.
{
  const d = dapp()
  const imp = wallet(d)
  await d.vc.handleMsg(await imp.approve({ priv: secp256k1.utils.randomSecretKey() }))
  assert.equal(d.state.approved, null, 'impersonator must not pair')
  assert.equal(d.vc.sessionKey, null)
  assert.equal(d.state.errors.length, 0, 'forged approvals are dropped silently (no attacker text in the UI)')
  const real = wallet(d)
  await d.vc.handleMsg(await real.approve())
  assert.equal(d.state.approved?.account, 'alice', 'real wallet still pairs afterwards')
  console.log('PASS: impersonator with its own key is rejected; real wallet still pairs')
}

// 4. Signature bound to session, dApp key, chain and time.
{
  const d = dapp()
  const w = wallet(d)
  for (const bad of [
    { sid: 'other-sid' },
    { dappPub: toBase64Url(generateX25519KeyPair().publicKey) },
    { chainId: '00'.repeat(32) },
    { ts: now() - 600 },
    { ts: now() + 600 },
  ]) await d.vc.handleMsg(await w.approve(bad))
  assert.equal(d.state.approved, null)
  // Signed for alice@active but claiming owner (or another account): the signature no longer matches.
  const good = JSON.parse(await w.approve())
  const inner = JSON.parse(await decryptPayload(w.keys.w2d, good.payload, aadV2('session_approve', d.sid)))
  await d.vc.handleMsg(msg({ ...good, payload: await w.seal('session_approve', { ...inner, permission: 'owner', seq: undefined }) }))
  await d.vc.handleMsg(msg({ ...good, payload: await w.seal('session_approve', { ...inner, account: 'bob', seq: undefined }) }))
  assert.equal(d.state.approved, null)
  await d.vc.handleMsg(await w.approve())
  assert.equal(d.state.approved?.account, 'alice')
  console.log('PASS: approval bound to sid, dApp key, chain, timestamp, account and permission')
}

async function paired(extra) {
  const d = dapp(extra)
  const w = wallet(d)
  await d.vc.handleMsg(await w.approve())
  assert.equal(d.state.approved?.protocol, 2)
  return { d, w }
}

// 5. Responses: AAD binds type/topic, keys are per direction, seq blocks replay.
{
  const { d, w } = await paired()
  const results = []
  const reqP = (id) => new Promise((res, rej) => d.vc.pending.set(id, { resolve: res, reject: rej })).then((r) => results.push([id, r]))
  const p1 = reqP('r1')

  // relabel: a response envelope sent as session_delete / pong
  const resp = JSON.parse(await w.send('response', { requestId: 'r1', txId: 'aa', blockNum: 7 }))
  await d.vc.handleMsg(msg({ ...resp, type: 'session_delete' }))
  await d.vc.handleMsg(msg({ ...resp, type: 'pong' }))
  // wrong topic in the clear
  await d.vc.handleMsg(msg({ ...resp, topic: 'other' }))
  // v marker stripped (downgrade attempt) is not accepted as v1 either
  await d.vc.handleMsg(msg({ type: resp.type, topic: resp.topic, payload: resp.payload }))
  // sealed with the dApp->wallet key (a reflected dApp message)
  await d.vc.handleMsg(await w.send('response', { requestId: 'r1', txId: 'bb' }, { key: w.keys.d2w }))
  assert.equal(d.state.disconnected, 0)
  assert.equal(results.length, 0)

  await d.vc.handleMsg(msg(resp))
  await p1
  assert.deepEqual(results[0], ['r1', { txId: 'aa', blockNum: 7 }])

  // replay of the same envelope, and an older seq, are ignored
  const p2 = reqP('r1')
  await d.vc.handleMsg(msg(resp))
  await d.vc.handleMsg(await w.send('response', { requestId: 'r1', txId: 'cc', seq: 1 }))
  assert.equal(results.length, 1)
  d.vc.pending.delete('r1'); void p2
  console.log('PASS: v2 rejects relabelled, wrong-topic, downgraded, reflected and replayed messages')
}

// 6. dApp messages are sealed with d2w + AAD + seq.
{
  const { d, w } = await paired()
  d.state.sent.length = 0
  await d.vc.send({ type: 'request', topic: d.sid, payload: { requestId: 'x', actions: [] } })
  const out = d.state.sent[0]
  assert.equal(out.v, 2)
  const inner = JSON.parse(await decryptPayload(w.keys.d2w, out.payload, aadV2('request', d.sid)))
  assert.equal(inner.requestId, 'x')
  assert.ok(Number.isSafeInteger(inner.seq) && inner.seq > 0)
  await assert.rejects(decryptPayload(w.keys.w2d, out.payload, aadV2('request', d.sid)))
  await assert.rejects(decryptPayload(w.keys.d2w, out.payload, aadV2('response', d.sid)))
  console.log('PASS: dApp seals v2 messages with its own direction key, AAD and seq')
}

// 7. Encrypted ping/pong with nonce.
{
  const { d, w } = await paired()
  let ponged = 0
  d.vc.pongResolve = () => { ponged++ }
  d.state.sent.length = 0
  await d.vc.sendPing()
  const ping = d.state.sent[0]
  const { nonce } = JSON.parse(await decryptPayload(w.keys.d2w, ping.payload, aadV2('ping', d.sid)))
  assert.ok(nonce)
  await d.vc.handleMsg(msg({ type: 'pong', topic: d.sid }))                      // bare pong
  await d.vc.handleMsg(await w.send('pong', { nonce: 'wrong' }))                 // wrong nonce
  assert.equal(ponged, 0)
  await d.vc.handleMsg(await w.send('pong', { nonce }))
  assert.equal(ponged, 1)
  await d.vc.handleMsg(await w.send('pong', { nonce }))                          // nonce used once
  assert.equal(ponged, 1)
  console.log('PASS: v2 pong must echo the encrypted ping nonce')
}

// 8. session_delete only from the wallet, sealed.
{
  const { d, w } = await paired()
  await d.vc.handleMsg(msg({ type: 'session_delete', topic: d.sid, v: 2 }))
  assert.equal(d.state.disconnected, 0)
  await d.vc.handleMsg(await w.send('session_delete', {}))
  assert.equal(d.state.disconnected, 1)
  assert.equal(store.get('vexconnect:session'), undefined)
  console.log('PASS: v2 session_delete accepted only when sealed by the wallet')
}

// Model a browser socket that stops accepting frames as soon as close() runs.
{
  const { d, w } = await paired()
  d.state.sent.length = 0
  const socket = d.vc.ws
  let closes = 0
  socket.close = () => { socket.readyState = 2; closes++ }
  d.vc.disconnect()
  assert.equal(d.vc.currentSession, null)
  assert.equal(d.vc.isConnected, false)
  assert.equal(store.has('vexconnect:session'), false)
  assert.equal(d.state.disconnected, 1)
  for (let i = 0; i < 100 && !closes; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(closes, 1)
  assert.deepEqual(d.state.sent.map(m => m.type), ['session_delete'])
  const [frame] = d.state.sent
  assert.equal(frame.topic, d.sid)
  assert.equal(frame.v, 2)
  const body = JSON.parse(await decryptPayload(w.keys.d2w, frame.payload, aadV2(frame.type, d.sid)))
  assert.deepEqual(Object.keys(body), ['seq'])
  assert.ok(Number.isSafeInteger(body.seq))
  d.vc.disconnect()
  assert.equal(d.state.disconnected, 1)
  console.log('PASS: disconnect sends one sealed session_delete before closing')
}

{
  const { d } = await paired()
  const socket = d.vc.ws
  socket.send = () => { throw new Error('transport lost') }
  socket.close = () => { socket.readyState = 3 }
  d.vc.disconnect()
  for (let i = 0; i < 100 && socket.readyState === 1; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(socket.readyState, 3)
  assert.equal(d.state.disconnected, 1)
  assert.equal(d.vc.currentSession, null)
  console.log('PASS: a failed final send still closes the socket')
}

{
  const { d } = await paired()
  let closes = 0
  d.vc.ws.close = () => { closes++ }
  let finish
  d.vc.send = () => new Promise(resolve => { finish = resolve })
  d.vc.disconnect()
  assert.equal(closes, 0)
  await new Promise(r => setTimeout(r, 2100))
  assert.equal(closes, 1)
  finish()
  await Promise.resolve()
  assert.equal(closes, 1)
  console.log('PASS: a stalled final send has a bounded close and cannot close twice')
}

// 9. requireV2: legacy wallets are ignored; it needs an on-chain verifier.
{
  assert.throws(() => new VexConnect({ dappName: 'T', dappUrl: 'https://d', requireV2: true }), /requireV2/)
  const d = dapp({ requireV2: true })
  let legacy = 0
  d.vc.on('legacyWallet', () => { legacy++ })
  const kp = generateX25519KeyPair()
  const key = deriveSessionKey(kp.secretKey, fromBase64Url(d.dappPubB64))
  const v1Approve = async () => msg({ type: 'session_approve', topic: d.sid, pub: toBase64Url(kp.publicKey),
    payload: await encryptPayload(key, JSON.stringify({ account: 'alice', publicKey: accountPub })) })
  await d.vc.handleMsg(await v1Approve())
  await d.vc.handleMsg(await v1Approve())
  assert.equal(d.state.approved, null, 'v1 approve ignored under requireV2')
  assert.equal(legacy, 1, 'legacyWallet fires once per pairing')
  const w = wallet(d)
  await d.vc.handleMsg(await w.approve())
  assert.equal(d.state.approved?.accountVerified, true)
  console.log('PASS: requireV2 ignores v1 wallets (legacyWallet fires once) and refuses to run without an account check')
}

// 10. Without a verifier (transition default) a v2 approval is signature-checked but not account-verified.
{
  store.clear()
  const vc = new VexConnect({ dappName: 'T', dappUrl: 'https://d' })
  const uri = new URL(vc.getUri().replace('vexconnect://', 'https://'))
  let approved = null
  vc.connectResolve = (s) => { approved = s }
  vc.ws = { readyState: 1, send() {}, close() {} }
  const d = { vc, sid: uri.searchParams.get('sid'), dappPubB64: uri.searchParams.get('pub'), chain: uri.searchParams.get('chain') }
  await vc.handleMsg(await wallet(d).approve())
  assert.equal(approved?.protocol, 2)
  assert.equal(approved?.accountVerified, false)
  console.log('PASS: v2 without verifier marks the session accountVerified=false')
}

// 11. Default RPC verifier.
{
  const legacy = 'VEX' + formatPublicKey(secp256k1.getPublicKey(accountPriv, true)).slice(7)
  // Build the legacy checksum properly (ripemd160 of the key, no suffix).
  const { ripemd160 } = await import('@noble/hashes/legacy.js')
  const { base58Encode } = await import('./dist/esm/antelope.js')
  const pubBytes = secp256k1.getPublicKey(accountPriv, true)
  const legacyKey = 'VEX' + base58Encode(Uint8Array.from([...pubBytes, ...ripemd160(pubBytes).subarray(0, 4)]))
  void legacy
  const account = (threshold, weight, perm = 'active') => ({
    account_name: 'alice',
    permissions: [{ perm_name: perm, required_auth: { threshold, keys: [{ key: legacyKey, weight }] } }],
  })
  const fake = (body) => async () => ({ ok: true, json: async () => body })
  assert.equal(await rpcAccountKeyVerifier('https://rpc', fake(account(1, 1)))('alice', 'active', accountPub), true)
  assert.equal(await rpcAccountKeyVerifier('https://rpc', fake(account(2, 1)))('alice', 'active', accountPub), false, 'multisig threshold')
  assert.equal(await rpcAccountKeyVerifier('https://rpc', fake(account(1, 1, 'owner')))('alice', 'active', accountPub), false, 'other permission')
  assert.equal(await rpcAccountKeyVerifier('https://rpc', fake({ ...account(1, 1), account_name: 'bob' }))('alice', 'active', accountPub), false)
  assert.equal(await rpcAccountKeyVerifier('https://rpc', async () => ({ ok: false }))('alice', 'active', accountPub), false)
  console.log('PASS: default RPC verifier accepts only a single key meeting the threshold')
}

// 12. Resume of a v2 session keeps v2 (encrypted nonce ping), and requireV2 drops stored v1 sessions.
{
  const { d } = await paired()
  const stored = store.get('vexconnect:session')
  const r = VexConnect.tryResume({ dappName: 'T', dappUrl: 'https://d.example' })
  assert.equal(r.protocol, 2)
  r.ws = { readyState: 1, send: (s) => d.state.sent.push(JSON.parse(s)), close() {} }
  d.state.sent.length = 0
  await r.sendPing()
  assert.equal(d.state.sent[0].v, 2)
  assert.ok(d.state.sent[0].payload)
  const p = JSON.parse(stored); p.protocol = 1
  store.set('vexconnect:session', JSON.stringify(p))
  assert.equal(VexConnect.tryResume({ dappName: 'T', dappUrl: 'https://d', requireV2: true, verifyAccountKey: verifier }), null)
  assert.equal(store.get('vexconnect:session'), undefined)
  console.log('PASS: v2 sessions resume as v2; requireV2 discards stored v1 sessions')
}

// 13. A signature from the account key verifies only against that digest.
{
  const digest = approveDigest({ sid: 's', dappPub: 'a', walletPub: 'b', chainId: 'c', account: 'alice', permission: 'active', ts: 1 })
  const sig = signer(accountPriv)(digest)
  assert.equal(verifyDigest(digest, sig, accountPub), true)
  assert.equal(verifyDigest(digest.map((x, i) => (i === 0 ? x ^ 1 : x)), sig, accountPub), false)
  console.log('PASS: SIG_K1 verification')
}


// 14. Field separator cannot be smuggled into the signed approval.
{
  assert.throws(() => approveDigest({ sid: 's', dappPub: 'a', walletPub: 'b', chainId: 'c', account: 'alice', permission: 'x|y', ts: 1 }), /\|/)
  const d = dapp()
  const w = wallet(d)
  // A wallet that signs whatever names it is given still cannot pass names with '|'.
  const good = JSON.parse(await w.approve())
  const inner = JSON.parse(await decryptPayload(w.keys.w2d, good.payload, aadV2('session_approve', d.sid)))
  for (const bad of [{ account: 'al|ice' }, { permission: 'active|owner' }, { account: 'ALICE' }, { account: '' }]) {
    await d.vc.handleMsg(msg({ ...good, payload: await w.seal('session_approve', { ...inner, ...bad, seq: undefined }) }))
  }
  await d.vc.handleMsg(msg({ ...good, pub: good.pub + 'A' }))
  assert.equal(d.state.approved, null)
  console.log('PASS: names with separators or invalid characters are refused before signature check')
}

// 15. An approval verified after the pairing was closed does not create a session.
{
  const d = dapp({ verifyAccountKey: async (...a) => { await new Promise(r => setTimeout(r, 50)); return verifier(...a) } })
  const w = wallet(d)
  const p = d.vc.handleMsg(await w.approve())
  d.vc.cleanup()
  await p
  assert.equal(d.state.approved, null)
  assert.equal(d.vc.session, null)
  assert.equal(store.get('vexconnect:session'), undefined)
  console.log('PASS: approval whose on-chain check ends after the pairing closed is discarded')
}

// 16. With a verifier, a v1 approval waits briefly and loses to a signed v2 approval.
{
  const d = dapp()
  const kp = generateX25519KeyPair()
  const key = deriveSessionKey(kp.secretKey, fromBase64Url(d.dappPubB64))
  const v1 = d.vc.handleMsg(msg({ type: 'session_approve', topic: d.sid, pub: toBase64Url(kp.publicKey),
    payload: await encryptPayload(key, JSON.stringify({ account: 'mallory', publicKey: accountPub })) }))
  await d.vc.handleMsg(await wallet(d).approve())
  await v1
  assert.equal(d.state.approved?.protocol, 2)
  assert.equal(d.state.approved?.account, 'alice')

  const d2 = dapp()
  const kp2 = generateX25519KeyPair()
  const key2 = deriveSessionKey(kp2.secretKey, fromBase64Url(d2.dappPubB64))
  const t0 = Date.now()
  await d2.vc.handleMsg(msg({ type: 'session_approve', topic: d2.sid, pub: toBase64Url(kp2.publicKey),
    payload: await encryptPayload(key2, JSON.stringify({ account: 'bob', publicKey: accountPub })) }))
  assert.ok(Date.now() - t0 >= 2900, 'v1 held for the grace period')
  assert.equal(d2.state.approved?.protocol, 1, 'a legacy wallet still pairs when no v2 answer arrives')
  console.log('PASS: v1 approval is held for a grace period and loses to a signed v2 approval')
}

// 17. requireV2 does not resume a stored v2 session that was never account-verified.
{
  store.clear()
  const vc = new VexConnect({ dappName: 'T', dappUrl: 'https://d' })
  const uri = new URL(vc.getUri().replace('vexconnect://', 'https://'))
  vc.connectResolve = () => {}
  vc.ws = { readyState: 1, send() {}, close() {} }
  await vc.handleMsg(await wallet({ vc, sid: uri.searchParams.get('sid'), dappPubB64: uri.searchParams.get('pub'), chain: uri.searchParams.get('chain') }).approve())
  assert.equal(JSON.parse(store.get('vexconnect:session')).session.accountVerified, false)
  assert.equal(VexConnect.tryResume({ dappName: 'T', dappUrl: 'https://d', requireV2: true, verifyAccountKey: verifier }), null)
  console.log('PASS: requireV2 discards stored v2 sessions without a verified account')
}

// 18. Forged approvals beyond the parallel limit wait instead of crowding out the real one.
{
  let calls = 0
  const slow = async (...a) => { calls++; await new Promise(r => setTimeout(r, 30)); return verifier(...a) }
  const d = dapp({ verifyAccountKey: slow })
  const forged = []
  for (let i = 0; i < 8; i++) forged.push(d.vc.handleMsg(await wallet(d).approve({ priv: secp256k1.utils.randomSecretKey() })))
  const real = d.vc.handleMsg(await wallet(d).approve())
  await Promise.all([...forged, real])
  assert.equal(d.state.approved?.account, 'alice')
  assert.equal(d.state.approved?.accountVerified, true)
  console.log('PASS: real approval is still verified behind a burst of forged ones')
}

// 19. Timeout after a failed on-chain check says so; a closed pairing cannot be reused.
{
  const RealWS = globalThis.WebSocket
  globalThis.WebSocket = class { static OPEN = 1; readyState = 0; addEventListener() {} send() {} close() {} }
  try {
    const d = dapp({ connectTimeoutMs: 200 })
    const err = d.vc.connect().catch((e) => e)
    await d.vc.handleMsg(await wallet(d).approve({ priv: secp256k1.utils.randomSecretKey() }))
    assert.match((await err).message, /could not be verified/)
    assert.match((await d.vc.connect().catch((e) => e)).message, /create a new VexConnect/)
  } finally {
    globalThis.WebSocket = RealWS
  }
  console.log('PASS: failed verification is reported at timeout; ended pairings cannot be reused')
}

console.log('test_v2: all checks passed')

// Paired sessions start keepalive intervals; exit explicitly once all checks ran.
process.exit(0)
