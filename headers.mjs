import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const html = readFileSync('.dist/index.html','utf8').replaceAll('\r\n','\n')
// Only the Worker build includes the checkout client. Pages stays static.
  .replace(' disabled>Checkout coming soon</button><p class="notice">Online ordering is temporarily unavailable.',
    '>Secure checkout</button><p class="notice" id="checkout-note" role="status">Applicable tax included. U.S. shipping $5.99 or free from $45.')
  .replace('renderProducts();renderCart();', () => 'renderProducts();\n' + readFileSync('checkout.js','utf8'))
if (!html.includes('id="checkout-note"') || !html.includes('checkout.onclick')) {
  throw Error('Storefront checkout markup changed')
}
writeFileSync('.dist/index.html',html)
const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(([,source]) => "'sha256-" + createHash('sha256').update(source).digest('base64') + "'")
if (!hashes.length) throw Error('Missing storefront script')
writeFileSync('.dist/_headers', `/*
  Content-Security-Policy: default-src 'none'; script-src ${hashes.join(' ')}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`)

// A separate, unlinked page distinguishes the static Pages fallback from Worker assets.
const check = readFileSync('checkout-check.html','utf8')
  .replace('GitHub Pages is serving this page. Checkout is disabled here.', 'Cloudflare is serving the checkout build.')
  .replace('Check the four root A records are proxied and the production Worker route is getfancyfloss.com/*.',
    '<a href="/api/store-status">Check payment configuration</a>')
writeFileSync('.dist/checkout-check.html',check)
