#!/usr/bin/env node
/**
 * 冒烟测试：验证反向代理的 Basic Auth、Host 归位与 WebSocket 升级。
 *
 * 用法：
 *   node test.js [port] [host]
 *   node test.js 18444            # 本地测试实例
 *   node test.js 18443            # 线上服务
 *
 * 依赖同目录（或其 secrets/ 子目录）下的 users.json。
 */
const https = require('node:https')
const fs = require('node:fs')
const path = require('node:path')

const HERE = __dirname
const DATA_DIR = fs.existsSync(path.join(HERE, 'secrets')) ? path.join(HERE, 'secrets') : HERE
const PORT = Number(process.argv[2] || 18443)
const HOST = process.argv[3] || '127.0.0.1'

const pair = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'users.json'), 'utf8'))[0]
const auth = 'Basic ' + Buffer.from(pair).toString('base64')

function get(withAuth) {
  return new Promise((resolve) => {
    const headers = withAuth ? { Authorization: auth } : {}
    const req = https.request(
      { host: HOST, port: PORT, path: '/', method: 'GET', rejectUnauthorized: false, headers, timeout: 15000 },
      (res) => {
        let length = 0
        res.on('data', (chunk) => { length += chunk.length })
        res.on('end', () => resolve({ status: res.statusCode, length }))
      },
    )
    req.on('error', (err) => resolve({ error: err.code || err.message }))
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }) })
    req.end()
  })
}

function websocket() {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: HOST, port: PORT, path: '/api/remote.mux', method: 'GET', rejectUnauthorized: false,
        headers: {
          Authorization: auth,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
          Origin: `https://${HOST}:${PORT}`,
        },
        timeout: 15000,
      },
      (res) => resolve({ status: res.statusCode }),
    )
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }) })
    req.on('error', (err) => resolve({ error: err.code || err.message }))
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }) })
    req.end()
  })
}

function post() {
  const body = Buffer.from('{"probe":1}')
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: HOST, port: PORT, path: '/api/remote.mux', method: 'POST',
        rejectUnauthorized: false,
        headers: {
          Authorization: auth,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Connection: 'close',
        },
        timeout: 15000,
      },
      (res) => { res.resume(); resolve({ status: res.statusCode }) },
    )
    req.on('error', (err) => resolve({ error: err.code || err.message }))
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }) })
    req.end(body)
  })
}

function report(name, result, expected) {
  const ok = result.status === expected
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(result)} (expected ${expected})`)
  return ok
}

;(async () => {
  if (!fs.existsSync(path.join(DATA_DIR, 'users.json'))) {
    console.error('users.json not found (put it in ./secrets/ or ./)')
    process.exit(2)
  }
  let ok = true
  ok = report('no auth  ', await get(false), 401) && ok
  ok = report('with auth', await get(true), 200) && ok
  ok = report('websocket', await websocket(), 101) && ok
  ok = report('post body', await post(), 404) && ok
  process.exit(ok ? 0 : 1)
})()
