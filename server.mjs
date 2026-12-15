#!/usr/bin/env node
/**
 * Galgame HS Translator — optional zero-dependency local server.
 *
 * It serves the static workbench and provides a same-origin `/api/proxy` relay
 * for model APIs that do not send CORS headers. It never stores API keys and
 * forwards requests only from the page it serves (or non-browser local calls).
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const MAX_PROXY_REQUEST_BYTES = 2 * 1024 * 1024
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000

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

  return {
    url: target.href,
    headers,
    body: JSON.stringify(payload.body),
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
      signal: AbortSignal.timeout(options.upstreamTimeoutMs),
    })
  } catch (error) {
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
  res.end(data)
}

/**
 * Create the HTTP server. Tests can pass a fetch implementation and a shorter
 * upstream timeout; production uses the global fetch.
 */
export function createServer(options = {}) {
  const settings = {
    root: options.root ? path.resolve(options.root) : ROOT,
    fetchImpl: options.fetchImpl || globalThis.fetch,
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
      json(res, 200, { ok: true, name: PACKAGE.name, version: PACKAGE.version })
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
    '  --port <number>   Port to listen on (default: 8787, env PORT)',
    '  --host <address>  Address to bind (default: 127.0.0.1, env HOST)',
    '  --help            Show this help',
    '',
    'Open http://127.0.0.1:8787 after starting the server.',
  ].join('\n'))
}

function parseCli(argv) {
  const result = {
    port: process.env.PORT ? Number(process.env.PORT) : 8787,
    host: process.env.HOST || '127.0.0.1',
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
    } else if (arg.startsWith('--port=')) {
      result.port = Number(arg.slice(7))
    } else if (arg.startsWith('--host=')) {
      result.host = arg.slice(7)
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
  const server = createServer()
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
    console.log('Proxy:   enabled at /api/proxy (same-origin requests only)')
    console.log('Press Ctrl+C to stop.')
  })
  const shutdown = function () {
    server.close(function () { process.exit(0) })
    setTimeout(function () { process.exit(0) }, 2000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
