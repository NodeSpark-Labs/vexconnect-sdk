<p align="center"><img src="assets/vexconnect-lockup.svg" alt="VexConnect" width="420"></p>

# @nodespark/vexconnect

Connect web dApps to Vexanium wallets — core SDK + modal UI.

Handles wallet discovery, QR pairing, encrypted sessions, transaction signing, and auto-reconnect. Works with any framework (React, Vue, Svelte, vanilla JS).

---

## Installation

```bash
npm install @nodespark/vexconnect
```

---

## Quick Start

```ts
import { openVexConnectModal } from '@nodespark/vexconnect'

const { session, bridge } = await openVexConnectModal({
  dappName: 'My dApp',
  dappUrl:  'https://mydapp.com',
})

console.log(session.account)   // "myaccount"
console.log(session.publicKey) // wallet's public key

// Send a transaction
const result = await bridge.sendTransaction({
  actions: [
    {
      account: 'vex.token',
      name: 'transfer',
      authorization: [{ actor: session.account, permission: 'active' }],
      data: {
        from:     session.account,
        to:       'otheraccount',
        quantity: '1.0000 VEX',
        memo:     'hello',
      },
    },
  ],
})

console.log(result.txId, result.blockNum)

// Disconnect
bridge.disconnect()
```

---

## API Reference

### `openVexConnectModal(options)`

Opens the wallet selection modal. Returns a `Promise<VexConnectResult>` that resolves when the user approves the connection.

Sessions are automatically persisted in `localStorage` — on the next page load, the SDK silently resumes the last session without showing the modal again.

```ts
const { session, bridge } = await openVexConnectModal({
  dappName:         'My dApp',           // required — shown in wallet's native approval screen
  dappUrl:          'https://mydapp.com', // required — shown in wallet's native approval screen
  dappIcon:         'https://mydapp.com/icon.png', // optional — sent to the wallet's native approval screen only, NOT rendered in the dApp-side modal (its header uses a fixed VexConnect brand mark)
  theme:            'dark',              // 'light' | 'dark' | 'auto' (default: 'auto')
  accentColor:      '#f59e0b',           // optional — override accent color
  connectTimeoutMs: 300_000,             // optional — pairing timeout (default: 5 min)
  rpcUrl:           'https://api.example', // optional — chain API used to verify the connected account (protocol v2)
  requireV2:        false,               // optional — accept only wallets that prove the account (needs rpcUrl or verifyAccountKey)
})
```

#### Account verification (protocol v2, since 1.1.0)

Wallets on VexConnect protocol v2 sign the pairing with a key of the account they connect. With `rpcUrl` (or your own `verifyAccountKey(account, permission, publicKey)`), the SDK checks that this key belongs to the account on chain, and the session gets `accountVerified: true`.

- `chainId` — chain the wallet must sign for. Default: Vexanium mainnet.
- `requireV2` — when `true`, wallets that only speak protocol v1 cannot connect. Keep it `false` until the wallets your users run have updated. The modal tells users of such wallets to update (see the `legacyWallet` event).
- While `requireV2` is `false`, a v1 approval can still connect (with `accountVerified: false`); the short wait the SDK applies to v1 approvals when an account check is configured is not a protection. Rely only on `requireV2: true` or on `accountVerified === true`.
- Check `session.permission` too if your dApp needs a specific permission (for example only `active`).
- Treat `account`/`publicKey` as a claim unless `accountVerified` is `true`. Even then, ask for a signed challenge before using the account for login.

#### `VexConnectResult`

| Field | Type | Description |
|-------|------|-------------|
| `session` | `VexSession` | Connected session info |
| `bridge` | `VexConnect` | Bridge instance for sending transactions |

#### `VexSession`

| Field | Type | Description |
|-------|------|-------------|
| `sessionId` | `string` | Unique session identifier |
| `account` | `string` | Connected Vexanium account name |
| `publicKey` | `string` | Wallet's active public key |
| `permission` | `string?` | Permission the wallet signed with (protocol v2) |
| `protocol` | `1 \| 2` | Protocol the wallet answered with |
| `accountVerified` | `boolean` | `true` only when a v2 approval was checked against the account's on-chain keys |

---

### `bridge.sendTransaction(request)`

Sends a transaction to the wallet for signing. The wallet shows an approval dialog; the promise resolves when the user approves.

```ts
const result = await bridge.sendTransaction({
  actions: [
    {
      account:       'vex.token',   // contract account
      name:          'transfer',      // action name
      authorization: [{ actor: session.account, permission: 'active' }],
      data: {                         // action data — resolved against live ABI
        from:     session.account,
        to:       'recipient',
        quantity: '10.0000 VEX',
        memo:     '',
      },
    },
  ],
})

// result.txId     — transaction ID
// result.blockNum — block number
```

Throws if the user rejects or the wallet doesn't respond within 120 seconds.

---

### `bridge.disconnect()`

Ends the session and clears persisted state.

```ts
bridge.disconnect()
```

---

### `bridge.on(event, handler)`

Listen for connection events.

```ts
bridge.on('disconnect', () => {
  console.log('Wallet disconnected')
  // update your UI
})

bridge.on('error', (err) => {
  console.error('Connection error:', err.message)
})
```

With `requireV2: true`, a wallet that only speaks protocol v1 cannot connect. The first time such a wallet approves during a pairing, `legacyWallet` fires so you can ask the user to update their wallet app (the built-in modal shows this notice for you). The approval is still ignored and pairing keeps waiting. The event is an unauthenticated hint, since anyone who saw the QR code can trigger it: use it only to show a message.

```ts
bridge.on('legacyWallet', () => {
  showNotice('Update your wallet app to connect')
})
```

---

### `bridge.currentSession`

Returns the active `VexSession`, or `null` if not connected.

```ts
const session = bridge.currentSession
if (session) {
  console.log('Connected as', session.account)
}
```

---

### `bridge.isConnected`

Returns `true` if there's an active session and the underlying WebSocket to the relay is open, `false` otherwise. Useful for guarding calls to `sendTransaction()` without waiting on a `disconnect` event first.

```ts
if (bridge.isConnected) {
  await bridge.sendTransaction({ actions: [...] })
}
```

---

## Framework Examples

### React

```tsx
import { useState } from 'react'
import { openVexConnectModal, VexConnect, VexSession } from '@nodespark/vexconnect'

export default function App() {
  const [session, setSession] = useState<VexSession | null>(null)
  const [bridge, setBridge]   = useState<VexConnect | null>(null)

  async function connect() {
    const result = await openVexConnectModal({
      dappName: 'My dApp',
      dappUrl:  'https://mydapp.com',
    })
    setSession(result.session)
    setBridge(result.bridge)
    result.bridge.on('disconnect', () => {
      setSession(null)
      setBridge(null)
    })
  }

  async function transfer() {
    if (!bridge || !session) return
    const result = await bridge.sendTransaction({
      actions: [{
        account:       'vex.token',
        name:          'transfer',
        authorization: [{ actor: session.account, permission: 'active' }],
        data: { from: session.account, to: 'recipient', quantity: '1.0000 VEX', memo: '' },
      }],
    })
    alert(`Tx: ${result.txId}`)
  }

  if (!session) {
    return <button onClick={connect}>Connect Wallet</button>
  }

  return (
    <div>
      <p>Connected: {session.account}</p>
      <button onClick={transfer}>Send 1 VEX</button>
      <button onClick={() => bridge?.disconnect()}>Disconnect</button>
    </div>
  )
}
```

### Vue 3

```vue
<script setup lang="ts">
import { ref } from 'vue'
import { openVexConnectModal, VexConnect, VexSession } from '@nodespark/vexconnect'

const session = ref<VexSession | null>(null)
const bridge  = ref<VexConnect | null>(null)

async function connect() {
  const result = await openVexConnectModal({
    dappName: 'My dApp',
    dappUrl:  'https://mydapp.com',
  })
  session.value = result.session
  bridge.value  = result.bridge
  result.bridge.on('disconnect', () => {
    session.value = null
    bridge.value  = null
  })
}
</script>

<template>
  <button v-if="!session" @click="connect">Connect Wallet</button>
  <div v-else>
    <p>Connected: {{ session.account }}</p>
    <button @click="bridge?.disconnect()">Disconnect</button>
  </div>
</template>
```

### Vanilla JS

```html
<button id="connect">Connect Wallet</button>
<p id="account"></p>

<script type="module">
  import { openVexConnectModal } from 'https://esm.sh/@nodespark/vexconnect'

  document.getElementById('connect').addEventListener('click', async () => {
    const { session, bridge } = await openVexConnectModal({
      dappName: 'My dApp',
      dappUrl:  window.location.origin,
    })
    document.getElementById('account').textContent = 'Connected: ' + session.account
    bridge.on('disconnect', () => {
      document.getElementById('account').textContent = ''
    })
  })
</script>
```

---

## How It Works

1. **Pairing** — The SDK connects to the VexConnect relay and generates a unique session URI. The modal shows a QR code and deep link.
2. **Handshake** — When the wallet scans or taps the link, both sides perform an X25519 ECDH key exchange over the relay. The derived session key never leaves the devices.
3. **Encryption** — All subsequent messages (transaction requests, approvals) are AES-GCM encrypted end-to-end. Protocol v2 uses a separate key per direction, binds each message to its type and session, and numbers messages so old ones cannot be resent.
4. **Account proof (v2)** — The wallet signs the pairing with a key of the connected account; the SDK verifies the signature and, with `rpcUrl`, the key on chain.
5. **Persistence** — The session is stored in `localStorage` with a 7-day TTL. Page reloads resume silently without re-pairing.
6. **Reconnect** — If the WebSocket drops, the SDK reconnects with exponential backoff (1s → 2s → 4s → 8s → 16s).

---

## License

Copyright (c) 2026 PT Nodespark Digital Tech.

You may use the unmodified SDK in your dApps and websites, including commercial ones. You may not modify it, rebrand it, or publish or sell it on its own. See [LICENSE](LICENSE) for the full terms. For other uses, contact info@nodespark.org.
