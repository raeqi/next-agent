// 本机接口令牌。每个安装一份，放在数据目录，权限 0600。
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const TOKEN_HEADER = 'x-shiyi-token'

export function tokenPath(home) {
  return join(home, 'token')
}

/** 首次启动生成 32 字节随机令牌，之后沿用。每次启动都把权限收成 0600。 */
export function loadToken(home) {
  const path = tokenPath(home)
  let token = existsSync(path) ? readFileSync(path, 'utf8').trim() : ''
  if (!/^[a-f0-9]{64}$/.test(token)) {
    token = randomBytes(32).toString('hex')
    writeFileSync(path, token + '\n', { mode: 0o600 })
  }
  chmodSync(path, 0o600)
  return token
}

/** 原生端被系统重新拉起时没有启动参数，靠这份文件找到正在听的后台。 */
export function daemonInfoPath(home) {
  return join(home, 'daemon.json')
}

export function writeDaemonInfo(home, { port, token }) {
  const path = daemonInfoPath(home)
  writeFileSync(path, JSON.stringify({ port, token }) + '\n', { mode: 0o600 })
  chmodSync(path, 0o600)
}

/** 没有 Origin 的请求视为本机 CLI 或原生端。带了 Origin 就必须是本服务自己。 */
export function originAllowed(origin, port) {
  if (origin == null || origin === '') return true
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`
}

/**
 * 敏感或会改状态的接口：先拒绝外来 Origin，再核对令牌。
 * @returns {{ok:true}|{ok:false,status:number,error:string}}
 */
export function authorize(req, { token, port }) {
  if (!originAllowed(req.headers.origin, port)) return { ok: false, status: 403, error: '来源不被允许' }
  const presented = req.headers[TOKEN_HEADER]
  if (typeof presented !== 'string' || presented !== token) return { ok: false, status: 401, error: '需要本机令牌' }
  return { ok: true }
}
