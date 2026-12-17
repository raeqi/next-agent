// 本机接口：令牌、来源、调试接口。不调用模型。
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import assert from 'node:assert/strict'

const root = mkdtempSync(join(tmpdir(), 'shiyi-auth-'))
let passed = 0
const check = (name, ok) => { assert.ok(ok, name); passed++; console.log('PASS', name) }

function call(port, { method = 'GET', path = '/', headers = {}, body = '', until } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
      }
      res.on('data', c => {
        chunks.push(c)
        if (until && until(Buffer.concat(chunks).toString('utf8'))) { res.destroy(); finish() }
      })
      res.on('end', finish)
      res.on('error', () => finish())
    })
    req.on('error', reject)
    req.end(body)
  })
}

function start(home, extraEnv = {}) {
  const port = 22000 + Math.floor(Math.random() * 20000)
  const env = { ...process.env, SHIYI_HOME: home, SHIYI_DRY: '1', ...extraEnv }
  for (const key of ['MODEL_API_KEY', 'MODEL_BASE_URL', 'MODEL_NAME', 'MODEL_TRIAGE_NAME', 'MODEL_DRAFT_NAME', 'SHIYI_API_KEY', 'SHIYI_PROVIDER', 'SHIYI_TRIAGE_MODEL', 'SHIYI_DRAFT_MODEL', 'MOONSHOT_API_KEY', 'DEEPSEEK_API_KEY', 'DEMO_MODE', 'SHIYI_DEBUG']) {
    if (!(key in extraEnv)) delete env[key]
  }
  const child = spawn(process.execPath, ['daemon/main.mjs', '--no-pet', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  child.stdout.on('data', d => { log += d })
  child.stderr.on('data', d => { log += d })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('后台没有启动\n' + log)), 8000)
    const onExit = code => { clearTimeout(timer); reject(new Error('后台退出 ' + code + '\n' + log)) }
    const done = () => {
      if (!log.includes('拾遗 daemon')) return
      clearTimeout(timer); child.off('exit', onExit); resolve()
    }
    child.on('exit', onExit)
    child.stdout.on('data', done)
    done()
  })
  return { port, child, ready, log: () => log }
}

async function stop(child) {
  child.kill('SIGTERM')
  await new Promise(r => {
    const t = setTimeout(() => { child.kill('SIGKILL'); r() }, 2000)
    child.on('exit', () => { clearTimeout(t); r() })
  })
}

const home = join(root, 'home')
mkdirSync(home, { recursive: true })
const seeded = 'ab'.repeat(32)
writeFileSync(join(home, 'token'), seeded + '\n', { mode: 0o644 })
chmodSync(join(home, 'token'), 0o644)

const server = start(home)
try {
  await server.ready
  const tokenPath = join(home, 'token')
  const token = readFileSync(tokenPath, 'utf8').trim()
  check('沿用已有令牌', token === seeded)
  check('令牌文件是 0600', (statSync(tokenPath).mode & 0o777) === 0o600)
  const infoPath = join(home, 'daemon.json')
  const info = JSON.parse(readFileSync(infoPath, 'utf8'))
  check('连接文件是 0600', (statSync(infoPath).mode & 0o777) === 0o600)
  check('连接文件写出端口和令牌', info.port === server.port && info.token === token)

  const auth = { 'x-shiyi-token': token }
  const json = { ...auth, 'content-type': 'application/json' }
  const evil = await call(server.port, { method: 'POST', path: '/action', headers: { ...json, origin: 'https://evil.example' }, body: JSON.stringify({ type: 'add-task', text: '不要执行' }) })
  check('跨源 POST /action 被拒绝', evil.status === 403)
  check('拒绝响应不含访问控制放行', !evil.headers['access-control-allow-origin'])

  const missing = await call(server.port, { method: 'POST', path: '/action', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'eyes', on: false }) })
  check('没有令牌的 POST /action 返回 401', missing.status === 401)
  const wrong = await call(server.port, { method: 'POST', path: '/action', headers: { ...json, 'x-shiyi-token': 'nope' }, body: JSON.stringify({ type: 'eyes', on: false }) })
  check('错误令牌返回 401', wrong.status === 401)
  for (const path of ['/observe', '/focus']) {
    const res = await call(server.port, { method: 'POST', path, headers: { 'content-type': 'application/json' }, body: '{}' })
    check(`没有令牌的 POST ${path} 返回 401`, res.status === 401)
  }
  check('没有令牌的 /events 返回 401', (await call(server.port, { path: '/events' })).status === 401)
  check('没有令牌的 /file 返回 401', (await call(server.port, { path: '/file?path=x' })).status === 401)

  const eyes = await call(server.port, { method: 'POST', path: '/action', headers: json, body: JSON.stringify({ type: 'eyes', on: false }) })
  check('无 Origin、带令牌可以改状态', eyes.status === 200)
  const own = await call(server.port, { method: 'POST', path: '/action', headers: { ...json, origin: `http://127.0.0.1:${server.port}` }, body: JSON.stringify({ type: 'eyes', on: true }) })
  check('本机 Origin 加令牌可以改状态', own.status === 200)

  const events = await call(server.port, { path: '/events', headers: auth, until: text => text.includes('\n\n') })
  check('/events 带令牌返回快照', events.status === 200 && /"demo":true/.test(events.body) && /"eyes":true/.test(events.body))
  check('跨源请求没有把任务写进去', !/"不要执行"/.test(events.body))

  const page = await call(server.port, { path: '/pet/' })
  check('桌宠页面带上令牌', page.status === 200 && page.body.includes(`content="${token}"`) && !page.headers['access-control-allow-origin'])
  const stolen = await call(server.port, { path: '/pet/', headers: { origin: 'https://evil.example' } })
  check('跨源读取桌宠页面被拒绝', stolen.status === 403 && !stolen.body.includes(token))
  check('调试接口默认关闭', (await call(server.port, { path: '/debug/last', headers: auth })).status === 404)

  await stop(server.child)
  const again = start(home)
  await again.ready
  check('重启后沿用同一令牌', readFileSync(tokenPath, 'utf8').trim() === token)
  check('重启后旧令牌仍然有效', (await call(again.port, { method: 'POST', path: '/action', headers: { 'content-type': 'application/json', 'x-shiyi-token': token }, body: JSON.stringify({ type: 'eyes', on: true }) })).status === 200)
  await stop(again.child)
} finally {
  server.child.kill('SIGTERM')
}

const debugHome = join(root, 'debug')
const debug = start(debugHome, { SHIYI_DEBUG: '1' })
try {
  await debug.ready
  const token = readFileSync(join(debugHome, 'token'), 'utf8').trim()
  check('打开调试后仍要令牌', (await call(debug.port, { path: '/debug/last' })).status === 401)
  const headers = { 'x-shiyi-token': token, 'content-type': 'application/json' }
  assert.equal((await call(debug.port, { method: 'POST', path: '/focus', headers, body: JSON.stringify({ bundle: 'com.demo.notes', name: '备忘录' }) })).status, 200)
  assert.equal((await call(debug.port, { method: 'POST', path: '/action', headers, body: JSON.stringify({ type: 'app-consent', app: '备忘录', choice: 'on' }) })).status, 200)
  const secret = '仅调试可见的原文-' + Math.random().toString(36).slice(2)
  assert.equal((await call(debug.port, { method: 'POST', path: '/observe', headers, body: JSON.stringify({ bundle: 'com.demo.notes', app: '备忘录', title: '记事', window: { w: 800, h: 600 }, lines: [{ text: secret, conf: 0.9, x: 0.1, y: 0.2, w: 0.4, h: 0.03 }] }) })).status, 200)
  const last = await call(debug.port, { path: '/debug/last', headers: { 'x-shiyi-token': token } })
  check('调试开关打开后，带令牌能看到 OCR', last.status === 200 && last.body.includes(secret))
  const leaked = await call(debug.port, { path: '/debug/last', headers: { 'x-shiyi-token': token, origin: 'https://evil.example' } })
  check('调试接口也拒绝跨源', leaked.status === 403 && !leaked.body.includes(secret))
} finally {
  await stop(debug.child)
  rmSync(root, { recursive: true, force: true })
}

console.log(`${passed} auth checks passed`)
