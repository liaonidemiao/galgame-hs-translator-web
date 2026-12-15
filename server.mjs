#!/usr/bin/env node
/**
 * Galgame HS Translator — optional zero-dependency local server.
 *
 * It serves the static workbench and provides a same-origin `/api/proxy` relay
 * for model APIs that do not send CORS headers. It never stores API keys and
 * forwards requests only from the page it serves (or non-browser local calls).
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const MAX_PROXY_REQUEST_BYTES = 2 * 1024 * 1024
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000
const DEFAULT_FALLBACK_CONNECT_TIMEOUT_MS = 10_000
const SYSTEM_PROXY_CACHE_TTL_MS = 10_000
const ROUTE_CACHE_TTL_MS = 5 * 60_000

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
}

const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "connect-src 'self' http: https:",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}

const BLOCKED_FORWARD_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'cookie',
  'origin',
  'referer',
  'accept-encoding',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
])

function json(res, status, payload, extraHeaders) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value)
  }
  res.end(JSON.stringify(payload))
}

function text(res, status, body, extraHeaders) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value)
  }
  res.end(body)
}

function methodNotAllowed(res, allow) {
  json(res, 405, { error: { message: 'Method not allowed' } }, { allow })
}

/**
 * Resolve a URL pathname to a file inside root. Dotfiles, traversal segments
 * and backslashes are rejected; directories are never listed.
 */
export function resolveStaticFile(root, pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (!decoded || decoded === '/') decoded = '/index.html'
  if (decoded.includes('\\') || decoded.includes('\0')) return null
  const segments = decoded.split('/').filter(Boolean)
  if (segments.length === 0) segments.push('index.html')
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.startsWith('.')) return null
  }
  const relative = segments.join(path.sep)
  const absoluteRoot = path.resolve(root)
  const absoluteFile = path.resolve(absoluteRoot, relative)
  if (absoluteFile !== absoluteRoot && !absoluteFile.startsWith(absoluteRoot + path.sep)) return null
  try {
    const stat = fs.statSync(absoluteFile)
    if (!stat.isFile()) return null
  } catch {
    return null
  }
  return absoluteFile
}

async function readBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) {
      const error = new Error('Request body is too large')
      error.status = 413
      throw error
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

function isSameOrigin(req, allowedOrigins) {
  const origin = req.headers.origin
  if (!origin) return true
  if (Array.isArray(allowedOrigins) && allowedOrigins.includes(origin)) return true
  const host = req.headers.host
  if (!host) return false
  return origin === `http://${host}` || origin === `https://${host}`
}

function isBlockedUpstream(hostname) {
  const host = hostname.toLowerCase()
  if (host === 'metadata.google.internal') return true
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4 && ipv4.slice(1).every(part => Number(part) <= 255)) {
    const first = Number(ipv4[1])
    const second = Number(ipv4[2])
    if (first === 127 && second === 0) return false
    if (first === 169 && second === 254) return true
  }
  return false
}

/**
 * Validate and normalize the local proxy payload. Returns a fetch-ready
 * description or throws an object with an HTTP status.
 */
export function validateProxyPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const error = new Error('Request body must be a JSON object')
    error.status = 400
    throw error
  }
  if (typeof payload.url !== 'string' || payload.url.length > 4096) {
    const error = new Error('url must be a string up to 4096 characters')
    error.status = 400
    throw error
  }
  let target
  try {
    target = new URL(payload.url)
  } catch {
    const error = new Error('url is not a valid URL')
    error.status = 400
    throw error
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    const error = new Error('Only http:// and https:// upstream URLs are allowed')
    error.status = 400
    throw error
  }
  if (target.username || target.password) {
    const error = new Error('Upstream URL must not contain credentials')
    error.status = 400
    throw error
  }
  if (isBlockedUpstream(target.hostname)) {
    const error = new Error('Link-local and cloud metadata upstreams are blocked by the local proxy')
    error.status = 400
    throw error
  }
  if (!payload.body || typeof payload.body !== 'object' || Array.isArray(payload.body)) {
    const error = new Error('body must be a JSON object')
    error.status = 400
    throw error
  }

  const headers = {}
  const setHeader = function (name, value) {
    const lower = name.toLowerCase()
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lower) delete headers[existing]
    }
    headers[name] = value
  }
  setHeader('Content-Type', 'application/json')
  if (payload.headers !== undefined) {
    if (!payload.headers || typeof payload.headers !== 'object' || Array.isArray(payload.headers)) {
      const error = new Error('headers must be a JSON object')
      error.status = 400
      throw error
    }
    for (const [name, rawValue] of Object.entries(payload.headers)) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
        const error = new Error(`Invalid header name: ${name}`)
        error.status = 400
        throw error
      }
      const lower = name.toLowerCase()
      if (BLOCKED_FORWARD_HEADERS.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-')) continue
      const value = String(rawValue)
      if (value.length > 8192 || /[\r\n]/.test(value)) {
        const error = new Error(`Invalid header value for ${name}`)
        error.status = 400
        throw error
      }
      setHeader(name, value)
    }
  }

  const networkMode = payload.networkMode === 'direct' || payload.networkMode === 'proxy'
    ? payload.networkMode
    : 'auto'

  return {
    url: target.href,
    headers,
    body: JSON.stringify(payload.body),
    networkMode,
  }
}

export function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0') return true
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4 && ipv4.slice(1).every(part => Number(part) <= 255)) {
    return Number(ipv4[1]) === 127
  }
  return false
}

export function normalizeProxyUrl(raw, defaultProtocol = 'http:') {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'direct' || lower === 'none' || lower === 'off' || lower === 'false') return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultProtocol}//${trimmed}`
  let parsed
  try {
    parsed = new URL(withScheme)
  } catch {
    return null
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol)) return null
  if (!parsed.hostname) return null
  return parsed
}

function defaultPortForProtocol(protocol) {
  if (protocol === 'https:') return 443
  if (protocol === 'http:') return 80
  if (protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks:') return 1080
  return 80
}

function wildcardToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

export function matchesNoProxy(targetUrl, noProxyRaw) {
  const url = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const port = url.port || String(defaultPortForProtocol(url.protocol))
  if (isLoopbackHost(host)) return true

  const rules = Array.isArray(noProxyRaw)
    ? noProxyRaw
    : String(noProxyRaw || '').split(/[,;\s]+/)

  for (const rawRule of rules) {
    const rule = String(rawRule || '').trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    if (rule === '<local>') {
      if (!host.includes('.') && !host.includes(':')) return true
      continue
    }

    let ruleHost = rule
    let rulePort = ''
    const portMatch = rule.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/)
    if (portMatch) {
      ruleHost = portMatch[1].replace(/^\[|\]$/g, '')
      rulePort = portMatch[2]
      if (rulePort !== port) continue
    } else {
      ruleHost = ruleHost.replace(/^\[|\]$/g, '')
    }

    if (ruleHost.includes('*')) {
      if (wildcardToRegex(ruleHost).test(host)) return true
      continue
    }
    if (ruleHost.startsWith('.')) {
      const bare = ruleHost.slice(1)
      if (host === bare || host.endsWith(ruleHost)) return true
      continue
    }
    if (host === ruleHost || host.endsWith('.' + ruleHost)) return true
  }
  return false
}

export function parseWindowsProxyOutput(output) {
  const text = String(output || '')
  const enableMatch = text.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i)
  const enabled = enableMatch ? Number(enableMatch[1]) === 1 : false
  if (!enabled) return { enabled: false, http: null, https: null, socks: null, noProxy: '' }

  const serverMatch = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
  const overrideMatch = text.match(/ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i)
  const rawServer = serverMatch ? serverMatch[1].trim() : ''
  const noProxy = overrideMatch ? overrideMatch[1].trim() : ''

  let httpProxy = null
  let httpsProxy = null
  let socksProxy = null

  if (rawServer.includes('=')) {
    for (const part of rawServer.split(';')) {
      const eq = part.indexOf('=')
      if (eq === -1) continue
      const scheme = part.slice(0, eq).trim().toLowerCase()
      const value = part.slice(eq + 1).trim()
      if (!value) continue
      if (scheme === 'http') httpProxy = normalizeProxyUrl(value, 'http:')
      else if (scheme === 'https') httpsProxy = normalizeProxyUrl(value, 'http:')
      else if (scheme === 'socks' || scheme === 'socks5') socksProxy = normalizeProxyUrl(value, 'socks5:')
    }
  } else if (rawServer) {
    const parsed = normalizeProxyUrl(rawServer, 'http:')
    if (parsed) {
      if (parsed.protocol.startsWith('socks')) {
        socksProxy = parsed
      } else {
        httpProxy = parsed
        httpsProxy = parsed
      }
    }
  }

  return {
    enabled: Boolean(httpProxy || httpsProxy || socksProxy),
    http: httpProxy,
    https: httpsProxy,
    socks: socksProxy,
    noProxy,
  }
}

export function parseMacProxyOutput(output) {
  const text = String(output || '')
  const readVal = key => {
    const match = text.match(new RegExp(`^\\s*${key}\\s*:\\s*([^\\r\\n]+)$`, 'm'))
    return match ? match[1].trim() : ''
  }
  const httpProxy = readVal('HTTPEnable') === '1' && readVal('HTTPProxy')
    ? normalizeProxyUrl(`${readVal('HTTPProxy')}:${readVal('HTTPPort') || '80'}`, 'http:')
    : null
  const httpsProxy = readVal('HTTPSEnable') === '1' && readVal('HTTPSProxy')
    ? normalizeProxyUrl(`${readVal('HTTPSProxy')}:${readVal('HTTPSPort') || '443'}`, 'http:')
    : null
  const socksProxy = readVal('SOCKSEnable') === '1' && readVal('SOCKSProxy')
    ? normalizeProxyUrl(`${readVal('SOCKSProxy')}:${readVal('SOCKSPort') || '1080'}`, 'socks5:')
    : null

  const exceptions = []
  const blockMatch = text.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/)
  if (blockMatch) {
    for (const line of blockMatch[1].split(/\r?\n/)) {
      const entry = line.match(/^\s*\d+\s*:\s*(.+)$/)
      if (entry) exceptions.push(entry[1].trim())
    }
  }

  return {
    enabled: Boolean(httpProxy || httpsProxy || socksProxy),
    http: httpProxy,
    https: httpsProxy,
    socks: socksProxy,
    noProxy: exceptions.join(','),
  }
}

function runCommandQuiet(command, args, timeoutMs = 2000) {
  return new Promise(resolve => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) resolve('')
      else resolve(String(stdout || ''))
    })
  })
}

async function detectOsSystemProxy() {
  if (process.platform === 'win32') {
    const output = await runCommandQuiet('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ])
    return parseWindowsProxyOutput(output)
  }
  if (process.platform === 'darwin') {
    const output = await runCommandQuiet('scutil', ['--proxy'])
    return parseMacProxyOutput(output)
  }
  return { enabled: false, http: null, https: null, socks: null, noProxy: '' }
}

function formatProxyLabel(proxyUrl) {
  if (!proxyUrl) return 'direct'
  return `${proxyUrl.protocol}//${proxyUrl.host}`
}

function makeTransportError(message, cause) {
  const error = new Error(message)
  error.isTransportError = true
  if (cause) error.cause = cause
  return error
}

function readExactBytes(socket, count) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const cleanup = () => {
      socket.off('readable', onReadable)
      socket.off('error', onError)
      socket.off('close', onClose)
      socket.off('end', onClose)
    }
    const onError = err => {
      cleanup()
      reject(makeTransportError(`Proxy socket error: ${err.message}`, err))
    }
    const onClose = () => {
      cleanup()
      reject(makeTransportError('Proxy closed connection during handshake'))
    }
    const onReadable = () => {
      while (total < count) {
        const chunk = socket.read(count - total)
        if (!chunk) break
        chunks.push(chunk)
        total += chunk.length
      }
      if (total >= count) {
        cleanup()
        resolve(Buffer.concat(chunks, total))
      }
    }
    socket.on('readable', onReadable)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.on('end', onClose)
    onReadable()
  })
}

async function openSocks5Tunnel(proxyUrl, targetHost, targetPort, connectTimeoutMs, signal) {
  const proxyPort = Number(proxyUrl.port) || 1080
  const socket = await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeTransportError('Request aborted'))
      return
    }
    const sock = net.connect({
      host: proxyUrl.hostname,
      port: proxyPort,
      autoSelectFamily: true,
    })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      sock.destroy()
      reject(makeTransportError(`SOCKS5 proxy connection timed out (${proxyUrl.host})`))
    }, connectTimeoutMs)
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      reject(makeTransportError('Request aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    sock.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(sock)
    })
    sock.once('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(makeTransportError(`SOCKS5 proxy connect failed (${proxyUrl.host}): ${err.message}`, err))
    })
  })

  const handshakeTimer = setTimeout(() => {
    socket.destroy(makeTransportError(`SOCKS5 handshake timed out (${proxyUrl.host})`))
  }, connectTimeoutMs)
  const onAbort = () => socket.destroy(makeTransportError('Request aborted'))
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const username = proxyUrl.username ? decodeURIComponent(proxyUrl.username) : ''
    const password = proxyUrl.password ? decodeURIComponent(proxyUrl.password) : ''
    const hasAuth = Boolean(username || password)
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))

    const greeting = await readExactBytes(socket, 2)
    if (greeting[0] !== 0x05) throw makeTransportError('Invalid SOCKS5 server response')
    if (greeting[1] === 0x02) {
      if (!hasAuth) throw makeTransportError('SOCKS5 proxy requires authentication')
      const userBuf = Buffer.from(username, 'utf8')
      const passBuf = Buffer.from(password, 'utf8')
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw makeTransportError('SOCKS5 credentials are too long')
      }
      socket.write(Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]))
      const authReply = await readExactBytes(socket, 2)
      if (authReply[1] !== 0x00) throw makeTransportError('SOCKS5 proxy authentication failed')
    } else if (greeting[1] !== 0x00) {
      throw makeTransportError(`SOCKS5 proxy rejected auth methods (0x${greeting[1].toString(16)})`)
    }

    const hostBuf = Buffer.from(targetHost, 'utf8')
    if (hostBuf.length > 255) throw makeTransportError('Target hostname is too long for SOCKS5')
    const portBuf = Buffer.allocUnsafe(2)
    portBuf.writeUInt16BE(targetPort, 0)
    socket.write(Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      portBuf,
    ]))

    const replyHead = await readExactBytes(socket, 4)
    if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
      throw makeTransportError(`SOCKS5 connect refused (code 0x${replyHead[1].toString(16)})`)
    }
    const atyp = replyHead[3]
    if (atyp === 0x01) {
      await readExactBytes(socket, 6)
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1)
      await readExactBytes(socket, lenBuf[0] + 2)
    } else if (atyp === 0x04) {
      await readExactBytes(socket, 18)
    } else {
      throw makeTransportError(`Unsupported SOCKS5 address type (0x${atyp.toString(16)})`)
    }
    return socket
  } catch (error) {
    socket.destroy()
    throw error.isTransportError ? error : makeTransportError(error.message || 'SOCKS5 handshake failed', error)
  } finally {
    clearTimeout(handshakeTimer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function buildProxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return null
  const user = decodeURIComponent(proxyUrl.username || '')
  const pass = decodeURIComponent(proxyUrl.password || '')
  return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')
}

function openHttpConnectTunnel(proxyUrl, targetHost, targetPort, connectTimeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeTransportError('Request aborted'))
      return
    }
    const proxyModule = proxyUrl.protocol === 'https:' ? https : http
    const proxyPort = Number(proxyUrl.port) || defaultPortForProtocol(proxyUrl.protocol)
    const authority = `${targetHost}:${targetPort}`
    const headers = { Host: authority }
    const proxyAuth = buildProxyAuthHeader(proxyUrl)
    if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth

    let settled = false
    const req = proxyModule.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      autoSelectFamily: true,
    })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      req.destroy()
      reject(makeTransportError(`HTTP proxy CONNECT timed out (${proxyUrl.host})`))
    }, connectTimeoutMs)

    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.destroy()
      reject(makeTransportError('Request aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.once('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(makeTransportError(`Proxy CONNECT failed with HTTP ${res.statusCode} (${proxyUrl.host})`))
        return
      }
      if (head && head.length > 0) socket.unshift(head)
      resolve(socket)
    })

    req.once('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(makeTransportError(`HTTP proxy connect failed (${proxyUrl.host}): ${err.message}`, err))
    })

    req.end()
  })
}

function upgradeToTls(socket, targetHost, connectTimeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy()
      reject(makeTransportError('Request aborted'))
      return
    }
    const servername = net.isIP(targetHost) ? undefined : targetHost
    const tlsSocket = tls.connect({ socket, servername })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      tlsSocket.destroy()
      reject(makeTransportError(`TLS handshake timed out (${targetHost})`))
    }, connectTimeoutMs)
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      tlsSocket.destroy()
      reject(makeTransportError('Request aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    tlsSocket.once('secureConnect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(tlsSocket)
    })
    tlsSocket.once('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(makeTransportError(`TLS handshake failed (${targetHost}): ${err.message}`, err))
    })
  })
}

async function sendViaRoute(targetUrlString, init, route, timeouts) {
  const target = new URL(targetUrlString)
  const targetPort = Number(target.port) || defaultPortForProtocol(target.protocol)
  const isHttps = target.protocol === 'https:'
  const bodyBuf = Buffer.isBuffer(init.body)
    ? init.body
    : Buffer.from(String(init.body || ''), 'utf8')
  const headers = { ...(init.headers || {}) }
  headers['Content-Length'] = String(bodyBuf.length)
  if (!headers.Host && !headers.host) headers.Host = target.host
  headers.Connection = 'close'

  const connectTimeoutMs = timeouts.connectTimeoutMs
  const totalTimeoutMs = timeouts.totalTimeoutMs
  const signal = init.signal

  let tunnelSocket = null
  let useHttpAbsoluteProxy = false

  if (route.kind === 'proxy') {
    const proxyUrl = route.proxyUrl
    if (proxyUrl.protocol.startsWith('socks')) {
      const rawSocket = await openSocks5Tunnel(proxyUrl, target.hostname, targetPort, connectTimeoutMs, signal)
      tunnelSocket = isHttps
        ? await upgradeToTls(rawSocket, target.hostname, connectTimeoutMs, signal)
        : rawSocket
    } else if (isHttps) {
      const rawSocket = await openHttpConnectTunnel(proxyUrl, target.hostname, targetPort, connectTimeoutMs, signal)
      tunnelSocket = await upgradeToTls(rawSocket, target.hostname, connectTimeoutMs, signal)
    } else {
      useHttpAbsoluteProxy = true
    }
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      if (tunnelSocket) tunnelSocket.destroy()
      reject(makeTransportError('Request aborted'))
      return
    }

    let settled = false
    let receivedHeaders = false
    let req

    const finishReject = err => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      clearTimeout(connectTimer)
      signal?.removeEventListener('abort', onAbort)
      if (req && !req.destroyed) req.destroy()
      if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy()
      reject(err)
    }

    const finishResolve = value => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      clearTimeout(connectTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }

    const totalTimer = setTimeout(() => {
      const err = new Error('Upstream API timed out')
      err.name = 'TimeoutError'
      if (!receivedHeaders) err.isTransportError = true
      finishReject(err)
    }, totalTimeoutMs)

    const connectTimer = setTimeout(() => {
      if (receivedHeaders) return
      const err = makeTransportError(`Upstream connect timed out (${route.kind === 'proxy' ? formatProxyLabel(route.proxyUrl) : target.host})`)
      err.name = 'TimeoutError'
      finishReject(err)
    }, connectTimeoutMs)

    const onAbort = () => {
      const err = new Error('Request aborted')
      err.name = signal?.reason?.name || 'AbortError'
      finishReject(err)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let reqModule
    let reqOptions
    if (useHttpAbsoluteProxy) {
      const proxyUrl = route.proxyUrl
      reqModule = proxyUrl.protocol === 'https:' ? https : http
      const proxyAuth = buildProxyAuthHeader(proxyUrl)
      const proxyHeaders = { ...headers }
      if (proxyAuth) proxyHeaders['Proxy-Authorization'] = proxyAuth
      reqOptions = {
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port) || defaultPortForProtocol(proxyUrl.protocol),
        method: init.method || 'POST',
        path: target.href,
        headers: proxyHeaders,
        agent: false,
        autoSelectFamily: true,
      }
    } else {
      reqModule = isHttps ? https : http
      reqOptions = {
        hostname: target.hostname,
        port: targetPort,
        method: init.method || 'POST',
        path: target.pathname + target.search,
        headers,
        agent: false,
        autoSelectFamily: true,
      }
      if (tunnelSocket) {
        reqOptions.createConnection = () => tunnelSocket
      }
    }

    req = reqModule.request(reqOptions, res => {
      receivedHeaders = true
      clearTimeout(connectTimer)

      const status = res.statusCode || 502
      if (useHttpAbsoluteProxy && status === 407) {
        res.resume()
        finishReject(makeTransportError(`HTTP proxy requires authentication (${route.proxyUrl.host})`))
        return
      }
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        finishReject(new Error(`Upstream returned unexpected redirect (HTTP ${status})`))
        return
      }

      const declaredLength = Number(res.headers['content-length'])
      if (Number.isFinite(declaredLength) && declaredLength > MAX_UPSTREAM_RESPONSE_BYTES) {
        res.destroy()
        const err = new Error('Upstream response is too large')
        err.isOversize = true
        finishReject(err)
        return
      }

      const chunks = []
      let size = 0
      res.on('data', chunk => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > MAX_UPSTREAM_RESPONSE_BYTES) {
          res.destroy()
          const err = new Error('Upstream response is too large')
          err.isOversize = true
          finishReject(err)
          return
        }
        chunks.push(bytes)
      })
      res.on('end', () => {
        const responseHeaders = new Headers()
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item)
          } else {
            responseHeaders.set(name, String(value))
          }
        }
        const buffer = Buffer.concat(chunks, size)
        if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy()
        finishResolve({
          status,
          headers: responseHeaders,
          routeKind: route.kind,
          arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
        })
      })
      res.on('error', err => {
        finishReject(new Error(`Could not read upstream response: ${err.message}`))
      })
    })

    req.on('socket', socket => {
      const clearConnect = () => clearTimeout(connectTimer)
      if (tunnelSocket) {
        // Tunnel is already established; ensure the socket is flowing for the HTTP parser.
        clearConnect()
        socket.resume()
        return
      }
      if (isHttps) socket.once('secureConnect', clearConnect)
      else socket.once('connect', clearConnect)
    })

    req.once('error', err => {
      if (!receivedHeaders) {
        finishReject(makeTransportError(err.message || 'network error', err))
      } else {
        finishReject(new Error(err.message || 'network error'))
      }
    })

    req.end(bodyBuf)
  })
}

function createSmartFetch(config = {}) {
  const env = config.env || process.env
  const detectSystemProxy = config.detectSystemProxy || detectOsSystemProxy
  const explicitProxyRaw = config.upstreamProxy !== undefined
    ? config.upstreamProxy
    : (env.GALTRANS_UPSTREAM_PROXY ?? env.UPSTREAM_PROXY)

  const routeCache = new Map()
  let systemProxyCache = null
  let systemProxyCheckedAt = 0

  async function getSystemProxyCached(forceRefresh = false) {
    const now = Date.now()
    if (!forceRefresh && systemProxyCache && now - systemProxyCheckedAt < SYSTEM_PROXY_CACHE_TTL_MS) {
      return systemProxyCache
    }
    try {
      systemProxyCache = await detectSystemProxy()
    } catch {
      systemProxyCache = { enabled: false, http: null, https: null, socks: null, noProxy: '' }
    }
    systemProxyCheckedAt = now
    return systemProxyCache
  }

  async function resolveProxyForTarget(targetUrl, forceRefresh = false) {
    if (isLoopbackHost(targetUrl.hostname) && !config.allowLoopbackProxy) return null

    if (explicitProxyRaw !== undefined && String(explicitProxyRaw).trim() !== '') {
      const normalized = String(explicitProxyRaw).trim().toLowerCase()
      if (normalized === 'direct' || normalized === 'none' || normalized === 'off') return null
      return normalizeProxyUrl(explicitProxyRaw, 'http:')
    }

    const noProxyEnv = env.NO_PROXY || env.no_proxy || ''
    const envProxyRaw = targetUrl.protocol === 'https:'
      ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '')
      : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '')

    if (envProxyRaw) {
      if (matchesNoProxy(targetUrl, noProxyEnv)) return null
      const parsed = normalizeProxyUrl(envProxyRaw, 'http:')
      if (parsed) return parsed
    }

    const sys = await getSystemProxyCached(forceRefresh)
    if (sys && sys.enabled) {
      if (matchesNoProxy(targetUrl, sys.noProxy)) return null
      if (targetUrl.protocol === 'https:') return sys.https || sys.http || sys.socks || null
      return sys.http || sys.https || sys.socks || null
    }

    return null
  }

  return async function smartFetch(targetUrlString, init = {}) {
    const targetUrl = new URL(targetUrlString)
    const networkMode = init.networkMode || 'auto'
    const totalTimeoutMs = Number.isFinite(init.upstreamTimeoutMs)
      ? init.upstreamTimeoutMs
      : DEFAULT_UPSTREAM_TIMEOUT_MS

    let proxyUrl = networkMode === 'direct' ? null : await resolveProxyForTarget(targetUrl, false)
    const cached = routeCache.get(targetUrl.origin)
    const cachedKind = cached && cached.expiresAt > Date.now() ? cached.kind : null

    const routes = []
    if (networkMode === 'direct') {
      routes.push({ kind: 'direct' })
    } else if (networkMode === 'proxy') {
      if (!proxyUrl) {
        proxyUrl = await resolveProxyForTarget(targetUrl, true)
      }
      if (!proxyUrl) {
        throw new Error('No system or environment proxy is configured for proxy-only mode')
      }
      routes.push({ kind: 'proxy', proxyUrl })
    } else {
      if (proxyUrl) {
        if (cachedKind === 'direct') {
          routes.push({ kind: 'direct' }, { kind: 'proxy', proxyUrl })
        } else {
          routes.push({ kind: 'proxy', proxyUrl }, { kind: 'direct' })
        }
      } else {
        routes.push({ kind: 'direct' })
      }
    }

    const errors = []
    for (let index = 0; index < routes.length; index += 1) {
      const route = routes[index]
      const hasFallback = index < routes.length - 1
      const connectTimeoutMs = hasFallback
        ? Math.min(DEFAULT_FALLBACK_CONNECT_TIMEOUT_MS, Math.max(2000, Math.floor(totalTimeoutMs / 2)))
        : Math.min(30_000, totalTimeoutMs)
      try {
        const response = await sendViaRoute(targetUrlString, init, route, {
          connectTimeoutMs,
          totalTimeoutMs,
        })
        routeCache.set(targetUrl.origin, {
          kind: route.kind,
          expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
        })
        return response
      } catch (error) {
        if (error && error.isOversize) throw error
        if (!error || !error.isTransportError) throw error
        routeCache.delete(targetUrl.origin)
        const label = route.kind === 'proxy' ? `proxy ${formatProxyLabel(route.proxyUrl)}` : 'direct'
        errors.push(`${label}: ${error.message}`)
        if (!hasFallback && networkMode === 'auto' && !proxyUrl && !isLoopbackHost(targetUrl.hostname)) {
          // User may have just turned on a system proxy after cache populated.
          const refreshedProxy = await resolveProxyForTarget(targetUrl, true)
          if (refreshedProxy) {
            proxyUrl = refreshedProxy
            routes.push({ kind: 'proxy', proxyUrl: refreshedProxy })
          }
        }
      }
    }

    const combined = new Error(errors.join(' | ') || 'network error')
    throw combined
  }
}

function writeStatic(req, res, root, pathname) {
  const file = resolveStaticFile(root, pathname)
  if (!file) {
    text(res, 404, 'Not found')
    return
  }
  const extension = path.extname(file).toLowerCase()
  const contentType = MIME_TYPES[extension] || 'application/octet-stream'
  let data
  try {
    data = fs.readFileSync(file)
  } catch {
    text(res, 500, 'Could not read file')
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', contentType)
  res.setHeader('content-length', String(data.length))
  res.setHeader('cache-control', 'no-cache')
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  if (req.method === 'HEAD') res.end()
  else res.end(data)
}

async function handleProxy(req, res, options) {
  if (!isSameOrigin(req, options.allowedOrigins)) {
    json(res, 403, { error: { message: 'Cross-origin proxy requests are not allowed' } })
    return
  }
  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    json(res, 415, { error: { message: 'Content-Type must be application/json' } })
    return
  }
  let raw
  try {
    raw = await readBody(req, MAX_PROXY_REQUEST_BYTES)
  } catch (error) {
    const status = error && error.status === 413 ? 413 : 400
    json(res, status, { error: { message: error && error.message ? error.message : 'Could not read request body' } })
    return
  }
  let payload
  try {
    payload = JSON.parse(raw.toString('utf8'))
  } catch {
    json(res, 400, { error: { message: 'Request body is not valid JSON' } })
    return
  }
  let target
  try {
    target = validateProxyPayload(payload)
  } catch (error) {
    json(res, error && error.status ? error.status : 400, { error: { message: error && error.message ? error.message : 'Invalid proxy request' } })
    return
  }

  let upstream
  try {
    upstream = await options.fetchImpl(target.url, {
      method: 'POST',
      headers: target.headers,
      body: target.body,
      redirect: 'error',
      networkMode: target.networkMode,
      upstreamTimeoutMs: options.upstreamTimeoutMs,
      signal: AbortSignal.timeout(options.upstreamTimeoutMs),
    })
  } catch (error) {
    if (error && error.isOversize) {
      json(res, 502, { error: { message: 'Upstream response is too large' } })
      return
    }
    const message = error && error.name === 'TimeoutError'
      ? 'Upstream API timed out'
      : `Upstream request failed: ${error && error.message ? error.message : 'network error'}`
    json(res, 502, { error: { message } })
    return
  }

  const declaredLength = Number(upstream.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPSTREAM_RESPONSE_BYTES) {
    try { await upstream.body?.cancel() } catch { /* ignore */ }
    json(res, 502, { error: { message: 'Upstream response is too large' } })
    return
  }

  let data
  try {
    data = Buffer.from(await upstream.arrayBuffer())
  } catch (error) {
    const message = error && error.name === 'TimeoutError'
      ? 'Upstream API timed out while reading the response'
      : `Could not read upstream response: ${error && error.message ? error.message : 'unknown error'}`
    json(res, 502, { error: { message } })
    return
  }
  if (data.length > MAX_UPSTREAM_RESPONSE_BYTES) {
    json(res, 502, { error: { message: 'Upstream response is too large' } })
    return
  }

  res.statusCode = upstream.status
  res.setHeader('content-type', upstream.headers.get('content-type') || 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  if (upstream.routeKind) res.setHeader('x-galtrans-route', upstream.routeKind)
  res.end(data)
}

/**
 * Create the HTTP server. Tests can pass a fetch implementation and a shorter
 * upstream timeout; production uses the universal smartFetch (supporting
 * direct, HTTP/HTTPS/SOCKS5 proxies, OS system proxy detection, and automatic
 * route fallback).
 */
export function createServer(options = {}) {
  const settings = {
    root: options.root ? path.resolve(options.root) : ROOT,
    fetchImpl: options.fetchImpl || createSmartFetch({
      upstreamProxy: options.upstreamProxy,
      detectSystemProxy: options.detectSystemProxy,
      env: options.env,
      allowLoopbackProxy: Boolean(options.allowLoopbackProxy),
    }),
    upstreamTimeoutMs: Number.isFinite(options.upstreamTimeoutMs) ? options.upstreamTimeoutMs : DEFAULT_UPSTREAM_TIMEOUT_MS,
    allowedOrigins: Array.isArray(options.allowedOrigins) ? options.allowedOrigins : [],
  }

  return http.createServer(async (req, res) => {
    let pathname
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname
    } catch {
      text(res, 400, 'Bad request')
      return
    }

    if (pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
      json(res, 200, { ok: true, name: PACKAGE.name, version: PACKAGE.version, proxy: true })
      return
    }

    if (pathname === '/api/proxy') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      try {
        await handleProxy(req, res, settings)
      } catch (error) {
        if (!res.writableEnded) {
          json(res, 500, { error: { message: error && error.message ? error.message : 'Internal proxy error' } })
        }
      }
      return
    }

    if (pathname.startsWith('/api/')) {
      json(res, 404, { error: { message: 'Not found' } })
      return
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      methodNotAllowed(res, 'GET, HEAD')
      return
    }
    writeStatic(req, res, settings.root, pathname)
  })
}

function printHelp() {
  console.log([
    'Galgame HS Translator — local web server',
    '',
    'Usage:',
    '  node server.mjs [options]',
    '  npm start',
    '',
    'Options:',
    '  --port <number>         Port to listen on (default: 8787, env PORT)',
    '  --host <address>        Address to bind (default: 127.0.0.1, env HOST)',
    '  --upstream-proxy <url>  Force upstream proxy (http/https/socks5) or "direct"',
    '  --help                  Show this help',
    '',
    'Network routing:',
    '  /api/proxy automatically detects system/environment proxies (HTTP/HTTPS/SOCKS5)',
    '  and falls back between proxy and direct connections when one route fails.',
    '',
    'Open http://127.0.0.1:8787 after starting the server.',
  ].join('\n'))
}

function parseCli(argv) {
  const result = {
    port: process.env.PORT ? Number(process.env.PORT) : 8787,
    host: process.env.HOST || '127.0.0.1',
    upstreamProxy: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    } else if (arg === '--port' && argv[index + 1]) {
      result.port = Number(argv[++index])
    } else if (arg === '--host' && argv[index + 1]) {
      result.host = argv[++index]
    } else if (arg === '--upstream-proxy' && argv[index + 1]) {
      result.upstreamProxy = argv[++index]
    } else if (arg.startsWith('--port=')) {
      result.port = Number(arg.slice(7))
    } else if (arg.startsWith('--host=')) {
      result.host = arg.slice(7)
    } else if (arg.startsWith('--upstream-proxy=')) {
      result.upstreamProxy = arg.slice(17)
    } else {
      console.error(`Unknown option: ${arg}`)
      console.error('Run node server.mjs --help for usage.')
      process.exit(2)
    }
  }
  if (!Number.isInteger(result.port) || result.port < 0 || result.port > 65535) {
    console.error('Port must be an integer between 0 and 65535.')
    process.exit(2)
  }
  return result
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const cli = parseCli(process.argv.slice(2))
  const server = createServer({ upstreamProxy: cli.upstreamProxy })
  server.on('error', function (error) {
    if (error && error.code === 'EADDRINUSE') {
      console.error(`Port ${cli.port} is already in use. Try: npm start -- --port 8788`)
    } else {
      console.error(error && error.message ? error.message : String(error))
    }
    process.exit(1)
  })
  server.listen(cli.port, cli.host, function () {
    const address = server.address()
    const port = address && typeof address === 'object' ? address.port : cli.port
    const displayHost = cli.host === '0.0.0.0' || cli.host === '::' ? '127.0.0.1' : cli.host
    console.log(`Galgame HS Translator ${PACKAGE.version}`)
    console.log(`Local:   http://${displayHost}:${port}`)
    console.log('Proxy:   enabled at /api/proxy (auto system/env proxy + direct fallback)')
    console.log('Press Ctrl+C to stop.')
  })
  const shutdown = function () {
    server.close(function () { process.exit(0) })
    setTimeout(function () { process.exit(0) }, 2000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
