// Unit checks for how the dApp side handles relay messages: forged pairing
// keys, unauthenticated session control messages and undecryptable payloads.
// Runs offline; messages are fed straight into the message handler.
import assert from 'node:assert/strict'

// Node 26 exposes a localStorage that warns and throws without a backing file;
// give the SDK a simple in-memory one instead.
const store = new Map()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
})

const { VexConnect } = await import('./dist/esm/index.js')
const { generateX25519KeyPair, deriveSessionKey, encryptPayload, toBase64Url, fromBase64Url } =
  await import('./dist/esm/crypto.js')

const opts = { dappName: 'Test', dappUrl: 'https://dapp.example' }

function pairing() {
  const vc = new VexConnect(opts)
  const uri = new URL(vc.getUri().replace('vexconnect://', 'https://'))
  const sid = uri.searchParams.get('sid')
  const dappPub = fromBase64Url(uri.searchParams.get('pub'))
  const state = { approved: null, rejected: null, disconnected: 0 }
  vc.connectResolve = (s) => { state.approved = s }
  vc.connectReject = (e) => { state.rejected = e }
  vc.on('disconnect', () => { state.disconnected++ })
  return { vc, sid, dappPub, state }
}

function wallet(dappPub) {
  const kp = generateX25519KeyPair()
  return { pub: toBase64Url(kp.publicKey), key: deriveSessionKey(kp.secretKey, dappPub) }
}

const msg = (o) => JSON.stringify(o)

// 1. A forged pub (no or bad payload) must not lock the pairing key.
{
  const { vc, sid, dappPub, state } = pairing()
  const intruder = generateX25519KeyPair()
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, pub: toBase64Url(intruder.publicKey) }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, pub: toBase64Url(intruder.publicKey),
    payload: { iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAAAA' } }))
  await vc.handleMsg(msg({ type: 'ping', topic: sid, pub: toBase64Url(intruder.publicKey) }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, pub: 'not-base64!!' }))
  assert.equal(vc.sessionKey, null, 'forged pub must not set the session key')
  assert.equal(state.approved, null)

  // The real wallet still pairs afterwards.
  const w = wallet(dappPub)
  const env = await encryptPayload(w.key, JSON.stringify({ account: 'alice', publicKey: 'PUB_K1_x' }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, payload: env, pub: w.pub }))
  assert.deepEqual(state.approved, { sessionId: sid, account: 'alice', publicKey: 'PUB_K1_x', protocol: 1, accountVerified: false })

  // 2. After pairing: a bare session_delete is ignored, an encrypted one ends the session.
  await vc.handleMsg(msg({ type: 'session_delete', topic: sid }))
  await vc.handleMsg(msg({ type: 'session_delete', topic: sid, payload: { iv: 'x', ct: 'y' } }))
  assert.ok(vc.currentSession, 'bare or undecryptable session_delete must be ignored')
  assert.equal(state.disconnected, 0)

  // 3. Garbage payloads are dropped without throwing.
  await vc.handleMsg(msg({ type: 'response', topic: sid, payload: { iv: '!!', ct: '!!' } }))
  await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, 'not json') }))
  await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, '[1,2]') }))
  await vc.handleMsg('not json at all')
  await vc.handleMsg('null')
  await vc.handleMsg(msg({ topic: sid }))
  assert.ok(vc.currentSession)

  // Relabelling the wallet's real approve envelope must not end or reject the
  // session, and replaying it must not renew the stored session.
  const approvedAt = JSON.parse(store.get('vexconnect:session')).approvedAt
  await new Promise((r) => setTimeout(r, 5))
  await vc.handleMsg(msg({ type: 'session_delete', topic: sid, payload: env }))
  await vc.handleMsg(msg({ type: 'session_reject', topic: sid, payload: env, pub: w.pub }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, payload: env, pub: w.pub }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, payload: env }))
  assert.ok(vc.currentSession, 'a relabelled approve envelope must not end the session')
  assert.equal(state.disconnected, 0)
  assert.equal(JSON.parse(store.get('vexconnect:session')).approvedAt, approvedAt, 'a replayed approve must not renew the session')
  // A delete must carry exactly {}.
  await vc.handleMsg(msg({ type: 'session_delete', topic: sid, payload: await encryptPayload(w.key, '{"x":1}') }))
  assert.ok(vc.currentSession)

  // The dApp's own request envelope reflected as a response must not resolve
  // the pending transaction; only the wallet's real response does.
  {
    const results = []
    vc.pending.set('req-1', { resolve: (r) => results.push(['ok', r]), reject: (e) => results.push(['err', e.message]) })
    const reqEnv = await encryptPayload(w.key, JSON.stringify({ requestId: 'req-1', actions: [{ account: 'vex.token', name: 'transfer' }] }))
    await vc.handleMsg(msg({ type: 'response', topic: sid, payload: reqEnv }))
    await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, '{"requestId":"req-1"}') }))
    await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, '{"requestId":"req-1","txId":"","blockNum":1}') }))
    await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, '{"requestId":"req-1","txId":"t","error":"e"}') }))
    assert.equal(results.length, 0, 'malformed or reflected responses must not settle the request')
    await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, '{"requestId":"req-1","txId":"abc","blockNum":42}') }))
    assert.deepEqual(results, [['ok', { txId: 'abc', blockNum: 42 }]])
    vc.pending.set('req-2', { resolve: (r) => results.push(['ok', r]), reject: (e) => results.push(['err', e.message]) })
    await vc.handleMsg(msg({ type: 'response', topic: sid, payload: await encryptPayload(w.key, '{"requestId":"req-2","error":"User rejected"}') }))
    assert.deepEqual(results[1], ['err', 'User rejected'])
  }

  // A second pub after pairing cannot replace the key.
  const other = wallet(dappPub)
  const otherEnv = await encryptPayload(other.key, JSON.stringify({ account: 'mallory', publicKey: 'PUB_K1_y' }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, payload: otherEnv, pub: other.pub }))
  assert.equal(vc.currentSession.account, 'alice', 'a later pub must not take over the session')

  await vc.handleMsg(msg({ type: 'session_delete', topic: sid, payload: await encryptPayload(w.key, '{}') }))
  assert.equal(vc.currentSession, null, 'encrypted session_delete must end the session')
  assert.equal(state.disconnected, 1)
}

// 4. session_reject: a bare one is ignored, the wallet's encrypted one is honoured.
{
  const { vc, sid, dappPub, state } = pairing()
  await vc.handleMsg(msg({ type: 'session_reject', topic: sid }))
  await vc.handleMsg(msg({ type: 'session_reject', topic: sid, pub: toBase64Url(generateX25519KeyPair().publicKey) }))
  assert.equal(state.rejected, null, 'bare session_reject must be ignored')

  const w = wallet(dappPub)
  // The wallet's approve envelope relabelled as a reject (a relay holding it
  // back) must not abort the pairing.
  const approveEnv = await encryptPayload(w.key, JSON.stringify({ approved: true, account: 'alice', publicKey: 'PUB_K1_x' }))
  await vc.handleMsg(msg({ type: 'session_reject', topic: sid, payload: approveEnv, pub: w.pub }))
  assert.equal(state.rejected, null, 'a relabelled approve must not reject the pairing')
  assert.equal(vc.sessionKey, null, 'a relabelled approve must not lock the key')

  const env = await encryptPayload(w.key, JSON.stringify({ reason: 'User rejected' }))
  await vc.handleMsg(msg({ type: 'session_reject', topic: sid, payload: env, pub: w.pub }))
  assert.match(String(state.rejected?.message), /User rejected/)
}

// 5. Messages without a pairing key yet and without pub are ignored.
{
  const { vc, sid, state } = pairing()
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, payload: { iv: 'a', ct: 'b' } }))
  assert.equal(state.approved, null)
  assert.equal(vc.sessionKey, null)
}

// A legacy wallet also needs the encrypted delete before the socket closes.
{
  const { vc, sid, dappPub } = pairing()
  const w = wallet(dappPub)
  const payload = await encryptPayload(w.key, JSON.stringify({ account: 'alice', publicKey: 'PUB_K1_x' }))
  await vc.handleMsg(msg({ type: 'session_approve', topic: sid, payload, pub: w.pub }))
  const events = []
  vc.ws = {
    readyState: WebSocket.OPEN,
    send: raw => events.push(JSON.parse(raw).type),
    close() { this.readyState = WebSocket.CLOSING; events.push('closed') },
  }
  vc.disconnect()
  for (let i = 0; i < 100 && events.length < 2; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(events, ['session_delete', 'closed'])
}

console.log('test_session: all checks passed')
