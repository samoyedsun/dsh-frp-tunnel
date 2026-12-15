/**
 * Small authenticated TLS reverse proxy in front of the DSH Web GUI.
 *
 * Listens on DSH_PROXY_PORT (default 18443) with TLS (server.crt / server.key),
 * asks for HTTP Basic auth, and forwards to http://127.0.0.1:14251 while
 * preserving Host = "127.0.0.1:<port>" so DSH's own Host/Origin trust fence and
 * cookie authority stay satisfied; this is what the frp TCP proxy reaches.
 *
 * Config via environment:
 *   DSH_PROXY_PORT   listen port          (default 18443)
 *   DSH_UPSTREAM     upstream host:port   (default 127.0.0.1:14251)
 *   DSH_TLS_CERT     certificate PEM      (default ./server.crt)
 *   DSH_TLS_KEY      private key PEM      (default ./server.key)
 *   DSH_PROXY_USERS  user:pass pairs, ';' separated; if unset reads ./users.json
 *                    (a JSON array of "user:pass" strings)
 */
const https = require('node:https')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const DATA_DIR = fs.existsSync(path.join(__dirname, 'secrets')) ? path.join(__dirname, 'secrets') : __dirname
const PORT = Number(process.env.DSH_PROXY_PORT || 18443)
const UPSTREAM = (process.env.DSH_UPSTREAM || '127.0.0.1:14251')
const CERT = process.env.DSH_TLS_CERT || path.join(DATA_DIR, 'server.crt')
const KEY = process.env.DSH_TLS_KEY || path.join(DATA_DIR, 'server.key')

function loadUsers() {
  if (process.env.DSH_PROXY_USERS) {
    return new Map(process.env.DSH_PROXY_USERS.split(';').filter(Boolean).map(p => p.split(':')))
  }
  const file = path.join(DATA_DIR, 'users.json')
  if (!fs.existsSync(file)) {
    console.error('no users configured: set DSH_PROXY_USERS or create users.json')
    process.exit(1)
  }
  return new Map(JSON.parse(fs.readFileSync(file, 'utf8')).map(p => p.split(':')))
}
const users = loadUsers()

// Injected upstream credential: the minted DSH browser-session cookie. The browser
// talking to this proxy never needs (and never sees) the DSH cookie itself.
const cookieFile = path.join(DATA_DIR, 'session-cookie.txt')
let dshCookie = ''
if (fs.existsSync(cookieFile)) {
  const m = /^cookie=(.+)$/m.exec(fs.readFileSync(cookieFile, 'utf8'))
  if (m) dshCookie = m[1].trim()
}
if (!dshCookie) console.warn('warning: session-cookie.txt missing; upstream requests will be unauthenticated')


function checkAuth(req) {
  const h = req.headers.authorization
  if (!h || !h.startsWith('Basic ')) return false
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8')
  const at = decoded.indexOf(':')
  if (at < 0) return false
  const user = decoded.slice(0, at)
  const pass = decoded.slice(at + 1)
  const expected = users.get(user)
  if (expected === undefined) return false
  const a = Buffer.from(pass)
  const b = Buffer.from(expected)
  return a.length === b.length && require('node:crypto').timingSafeEqual(a, b)
}

const server = https.createServer({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) }, (req, res) => {
  if (!checkAuth(req)) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="DSH Web", charset="UTF-8"',
      'content-type': 'text/plain; charset=utf-8',
    })
    res.end('authentication required\n')
    return
  }

  // Re-home the request onto the upstream authority so DSH sees a loopback Host.
  const target = new URL(req.url, `http://${UPSTREAM}`)
  const headers = { ...req.headers }
  headers.host = UPSTREAM
  headers.cookie = dshCookie
  if (headers.origin) headers.origin = `http://${UPSTREAM}`
  headers['x-forwarded-for'] = req.socket.remoteAddress || ''
  headers['x-forwarded-proto'] = 'https'

  const upstreamReq = http.request({
    hostname: '127.0.0.1',
    port: Number(UPSTREAM.split(':')[1]),
    path: target.pathname + target.search,
    method: req.method,
    headers,
  }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers)
    upRes.pipe(res)
  })

  upstreamReq.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`bad gateway: ${e.message}\n`)
  })
  req.on('aborted', () => upstreamReq.destroy())
  req.pipe(upstreamReq)
})

// WebSocket / upgrade passthrough (DSH uses /api/remote.mux WebSocket).
server.on('upgrade', (req, socket, head) => {
  if (!checkAuth(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    socket.destroy()
    return
  }
  const port = Number(UPSTREAM.split(':')[1])
  const headers = { ...req.headers }
  headers.host = UPSTREAM
  headers.cookie = dshCookie
  if (headers.origin) headers.origin = `http://${UPSTREAM}`
  headers['x-forwarded-proto'] = 'https'
  const up = require('node:net').connect(port, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
    for (const [k, v] of Object.entries(headers)) {
      for (const val of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${val}`)
    }
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head && head.length) up.write(head)
    socket.pipe(up).pipe(socket)
  })
  up.on('error', () => socket.destroy())
  socket.on('error', () => up.destroy())
})

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log('port ' + PORT + ' already in use; another proxy instance is running')
    process.exit(0)
  }
  console.error(e)
  process.exit(1)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DSH TLS proxy listening on https://127.0.0.1:${PORT} -> http://${UPSTREAM}`)
})
