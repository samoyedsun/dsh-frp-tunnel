#!/usr/bin/env node
/**
 * Mint the DSH web browser-session cookie for a given authority, using the
 * persistent signing secret DSH already stores in $DSH_HOME/.credentials.yaml
 * (record: client-connection/browser-session, kind: grant).
 *
 * Why: `dsh web` normally sets this cookie when you first open the startup URL
 * carrying the per-process token. Over a tunnel you cannot reuse that URL
 * elsewhere, but the cookie itself is bound only to "host:port" and signed by a
 * durable secret, so an equivalent cookie can be minted locally and pasted into
 * the remote browser once (valid 30 days by default).
 *
 * Usage:  node mint-session-cookie.js [authority] [maxAgeDays]
 *         authority defaults to 127.0.0.1:14251
 *
 * Output: writes session-cookie.txt next to this script and prints name/expiry.
 * Treat that file like a password: it grants owner access to this harness.
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const authority = process.argv[2] || '127.0.0.1:14251'
const maxAgeDays = Number(process.argv[3] || 30)

const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh')
const DATA_DIR = fs.existsSync(path.join(__dirname, 'secrets')) ? path.join(__dirname, 'secrets') : __dirname
const credFile = path.join(home, '.credentials.yaml')
const yaml = fs.readFileSync(credFile, 'utf8')

const marker = 'client-connection/browser-session:'
const at = yaml.indexOf(marker)
if (at === -1) {
  console.error(`no browser-session record in ${credFile}`)
  process.exit(1)
}
const m = /secret:\s*["']?([A-Za-z0-9_-]{43})/.exec(yaml.slice(at))
if (!m) {
  console.error('browser-session record has no 32-byte base64url secret')
  process.exit(1)
}
const secret = Buffer.from(m[1].replaceAll('-', '+').replaceAll('_', '/') + '=', 'base64')
if (secret.byteLength !== 32) {
  console.error(`unexpected secret length ${secret.byteLength}`)
  process.exit(1)
}

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')

const name = 'dsh-auth-' + b64url(crypto.createHash('sha256').update(authority).digest())
const issuedAt = Date.now()
const expiresAt = issuedAt + maxAgeDays * 86400000
const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'))
const sig = b64url(crypto.createHmac('sha256', secret).update(body).digest())
const value = `v1.${body}.${sig}`

const out = path.join(DATA_DIR, 'session-cookie.txt')
fs.writeFileSync(out, [
  `# DSH browser-session cookie for authority ${authority}`,
  `# expires: ${new Date(expiresAt).toISOString()}`,
  `# Paste as one cookie in the remote browser (DevTools -> Application -> Cookies).`,
  `name=${name}`,
  `value=${value}`,
  `cookie=${name}=${value}`,
  '',
].join('\n'), 'utf8')

console.log(`authority : ${authority}`)
console.log(`cookie    : ${name}`)
console.log(`expires   : ${new Date(expiresAt).toISOString()}`)
console.log(`written   : ${out}`)
