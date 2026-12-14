// Checks that registry/dApp data cannot become markup, script URLs or CSS.
import assert from 'node:assert'

const { escapeHtml, safeAppLink, safeCssColor, safeHttpsUrl, safeImageUrl, sanitizeWallets } =
  await import('./dist/esm/safe.js')

// HTML escaping
assert.strictEqual(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
assert.strictEqual(escapeHtml("a&b'c"), 'a&amp;b&#39;c')
assert.strictEqual(escapeHtml(undefined), '')
assert.strictEqual(escapeHtml(null), '')

// Links used for navigation
assert.strictEqual(safeAppLink('vexvault://'), 'vexvault://')
assert.strictEqual(safeAppLink('nodespark://vc'), 'nodespark://vc')
assert.strictEqual(safeAppLink('https://wallet.example/vc'), 'https://wallet.example/vc')
for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd',
  'http://wallet.example', 'nodespark://vc"><script>', 'no-scheme', '', 42, null]) {
  assert.strictEqual(safeAppLink(bad), undefined, `safeAppLink should reject ${String(bad)}`)
}

for (const bad of ['intent://scan/#Intent;scheme=x;end', 'vexvault:', 'tel:123', 'vexvault://a\u0000b']) {
  assert.strictEqual(safeAppLink(bad), undefined, `safeAppLink should reject ${JSON.stringify(bad)}`)
}

// Store and image URLs
assert.strictEqual(safeHttpsUrl('https://play.google.com/store/apps/details?id=x'), 'https://play.google.com/store/apps/details?id=x')
assert.strictEqual(safeHttpsUrl('http://play.google.com/'), undefined)
assert.strictEqual(safeHttpsUrl('javascript:alert(1)'), undefined)
assert.strictEqual(safeImageUrl('https://connect.nodespark.org/icons/a.png'), 'https://connect.nodespark.org/icons/a.png')
assert.strictEqual(safeImageUrl('javascript:alert(1)'), undefined)
assert.strictEqual(safeImageUrl('data:image/svg+xml,<svg onload=alert(1)>'), undefined)
assert.strictEqual(safeImageUrl('http://evil.example/a.png'), undefined)

// Opaque page origin (sandboxed iframe, Capacitor): absolute https icons still
// pass, nothing counts as same-origin.
globalThis.location = { origin: 'null', href: 'capacitor://localhost/' }
assert.strictEqual(safeImageUrl('https://connect.nodespark.org/icons/a.png'), 'https://connect.nodespark.org/icons/a.png')
assert.strictEqual(safeImageUrl('icons/a.png'), undefined)
// Normal page: relative icons resolve against the document base, like the browser.
globalThis.location = { origin: 'https://dapp.example', href: 'https://dapp.example/app/' }
globalThis.document = { baseURI: 'https://dapp.example/app/' }
assert.strictEqual(safeImageUrl('icons/a.png'), 'https://dapp.example/app/icons/a.png')
assert.strictEqual(safeImageUrl('/icons/a.png'), 'https://dapp.example/icons/a.png')
delete globalThis.document
delete globalThis.location

// CSS colour
assert.strictEqual(safeCssColor('#14b8a6'), '#14b8a6')
assert.strictEqual(safeCssColor('rgb(20, 184, 166)'), 'rgb(20, 184, 166)')
assert.strictEqual(safeCssColor('teal'), 'teal')
assert.strictEqual(safeCssColor('oklch(70% 0.1 200)'), 'oklch(70% 0.1 200)')
assert.strictEqual(safeCssColor('var(--accent)'), 'var(--accent)')
assert.strictEqual(safeCssColor('rgb(1,2,3);color:red'), undefined)
assert.strictEqual(safeCssColor('red}body{display:none'), undefined)
assert.strictEqual(safeCssColor('url(https://evil.example)'), undefined)

// Wallet list sanitising
const wallets = sanitizeWallets([
  {
    id: 'vexvault', name: 'VexVault', iconUrl: 'https://connect.nodespark.org/icons/vexvault.png',
    description: 'Self-custody wallet', deepLinkScheme: 'vexvault://',
    playStoreUrl: 'https://play.google.com/store/apps/details?id=com.nodespark.vexvault',
  },
  {
    id: 'evil', name: '<img src=x onerror=alert(1)>', iconUrl: 'https://evil.example/i.png',
    deepLinkScheme: 'javascript:alert(1)', universalLink: 'data:text/html,x',
    playStoreUrl: 'javascript:alert(1)', appStoreUrl: 'http://apps.apple.com/x',
  },
  { id: 'noicon', name: 'No icon', iconUrl: 'javascript:alert(1)' },
  { name: 'No id', iconUrl: 'https://a.example/i.png' },
  'not an object',
  null,
])
assert.strictEqual(wallets.length, 2)
assert.deepStrictEqual(wallets[0], {
  id: 'vexvault', name: 'VexVault', iconUrl: 'https://connect.nodespark.org/icons/vexvault.png',
  description: 'Self-custody wallet', deepLinkScheme: 'vexvault://', universalLink: undefined,
  playStoreUrl: 'https://play.google.com/store/apps/details?id=com.nodespark.vexvault', appStoreUrl: undefined,
})
// The name is kept as text (escaped when rendered); every unsafe link is gone.
assert.strictEqual(wallets[1].name, '<img src=x onerror=alert(1)>')
assert.strictEqual(wallets[1].deepLinkScheme, undefined)
assert.strictEqual(wallets[1].universalLink, undefined)
assert.strictEqual(wallets[1].playStoreUrl, undefined)
assert.strictEqual(wallets[1].appStoreUrl, undefined)
assert.deepStrictEqual(sanitizeWallets({ wallets: [] }), [])
assert.deepStrictEqual(sanitizeWallets(undefined), [])

console.log('test_safe: all checks passed')
