import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const html = readFileSync('.dist/index.html','utf8').replaceAll('\r\n','\n')
const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(([,source]) => "'sha256-" + createHash('sha256').update(source).digest('base64') + "'")
if (!hashes.length) throw Error('Missing storefront script')
writeFileSync('.dist/_headers', `/*
  Content-Security-Policy: default-src 'none'; script-src ${hashes.join(' ')}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`)
