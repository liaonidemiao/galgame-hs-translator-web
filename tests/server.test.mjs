import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createServer,
  resolveStaticFile,
  validateProxyPayload,
  parseWindowsProxyOutput,
  parseMacProxyOutput,
  matchesNoProxy,
  isLoopbackHost,
  normalizeProxyUrl,
} from '../server.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()))
}

async function startMockUpstream() {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    calls.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: text ? JSON.parse(text) : null,
    })
    res.statusCode = 200
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('set-cookie', 'upstream=should-not-leak; Path=/')
    res.end(JSON.stringify({
      id: 'mock-completion',
      choices: [{ index: 0, message: { role: 'assistant', content: '[{"id":0,"text":"译文"}]' }, finish_reason: 'stop' }],
    }))
  })
  const port = await listen(server)
  return { server, port, calls }
}

test('resolveStaticFile blocks traversal, dotfiles, directories and backslashes', () => {
  assert.equal(resolveStaticFile(ROOT, '/'), path.join(ROOT, 'index.html'))
  assert.equal(resolveStaticFile(ROOT, '/src/app.js'), path.join(ROOT, 'src', 'app.js'))
  assert.equal(resolveStaticFile(ROOT, '/../package.json'), null)
  assert.equal(resolveStaticFile(ROOT, '/%2e%2e/package.json'), null)
  assert.equal(resolveStaticFile(ROOT, '/.git/config'), null)
  assert.equal(resolveStaticFile(ROOT, '/src'), null)
  assert.equal(resolveStaticFile(ROOT, '/src%5capp.js'), null)
  assert.equal(resolveStaticFile(ROOT, '/%00index.html'), null)
})

test('validateProxyPayload builds a safe upstream request and rejects unsafe inputs', () => {
  const valid = validateProxyPayload({
    url: 'https://api.example.com/v1/chat/completions',
    headers: {
      Authorization: 'Bearer user-key',
      'content-type': 'application/json',
      Host: 'evil.example',
      Cookie: 'secret',
      'X-Trace': 'ok',
    },
    body: { model: 'demo', messages: [] },
  })
  assert.equal(valid.url, 'https://api.example.com/v1/chat/completions')
  assert.equal(valid.headers.Authorization, 'Bearer user-key')
  assert.equal(valid.headers['X-Trace'], 'ok')
  assert.equal(valid.headers.Host, undefined)
  assert.equal(valid.headers.Cookie, undefined)
  assert.deepEqual(JSON.parse(valid.body), { model: 'demo', messages: [] })

  assert.throws(() => validateProxyPayload({ url: 'ftp://example.com', body: {} }), /Only http/)
  assert.throws(() => validateProxyPayload({ url: 'https://user:pass@example.com', body: {} }), /must not contain credentials/)
  assert.throws(() => validateProxyPayload({ url: 'http://169.254.169.254/latest/meta-data/', body: {} }), /metadata/)
  assert.throws(() => validateProxyPayload({ url: 'https://api.example.com', body: [] }), /body must be a JSON object/)
  assert.throws(() => validateProxyPayload({ url: 'https://api.example.com', body: {}, headers: { 'X-Test': 'a\r\nb' } }), /Invalid header value/)
})

test('static server serves the workbench with security headers and no directory listing', async () => {
  const server = createServer({ root: ROOT })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const index = await fetch(base + '/')
    assert.equal(index.status, 200)
    assert.match(index.headers.get('content-type'), /text\/html/)
    assert.match(index.headers.get('content-security-policy'), /default-src 'self'/)
    assert.equal(index.headers.get('x-frame-options'), 'DENY')
    const html = await index.text()
    assert.match(html, /Galgame HS Translator/)
    assert.match(html, /src\/app\.js/)

    const app = await fetch(base + '/src/app.js')
    assert.equal(app.status, 200)
    assert.match(app.headers.get('content-type'), /javascript/)

    const health = await (await fetch(base + '/healthz')).json()
    assert.equal(health.ok, true)
    assert.equal(health.name, 'galgame-hs-translator-web')

    const dotfile = await fetch(base + '/.env')
    assert.equal(dotfile.status, 404)
    const traversal = await fetch(base + '/%2e%2e%2fpackage.json')
    assert.equal(traversal.status, 404)
    const missingApi = await fetch(base + '/api/unknown')
    assert.equal(missingApi.status, 404)
    const postStatic = await fetch(base + '/', { method: 'POST' })
    assert.equal(postStatic.status, 405)
    assert.equal(postStatic.headers.get('allow'), 'GET, HEAD')
  } finally {
    await close(server)
  }
})

test('same-origin proxy forwards the request and never leaks upstream cookies', async () => {
  const upstream = await startMockUpstream()
  const server = createServer({ root: ROOT })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const payload = {
      url: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
        'X-Custom': 'yes',
      },
      body: {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'hello' }],
      },
    }
    const response = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify(payload),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('set-cookie'), null)
    const data = await response.json()
    assert.equal(data.choices[0].message.content, '[{"id":0,"text":"译文"}]')

    assert.equal(upstream.calls.length, 1)
    assert.equal(upstream.calls[0].method, 'POST')
    assert.equal(upstream.calls[0].url, '/v1/chat/completions')
    assert.equal(upstream.calls[0].headers.authorization, 'Bearer test-key')
    assert.equal(upstream.calls[0].headers['x-custom'], 'yes')
    assert.equal(upstream.calls[0].body.model, 'mock-model')
    assert.deepEqual(upstream.calls[0].body.messages, [{ role: 'user', content: 'hello' }])
  } finally {
    await close(server)
    await close(upstream.server)
  }
})

test('proxy rejects cross-origin browser requests, metadata upstreams and wrong methods', async () => {
  const upstream = await startMockUpstream()
  const server = createServer({ root: ROOT })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const proxy = body => fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const get = await fetch(base + '/api/proxy')
    assert.equal(get.status, 405)
    assert.equal(get.headers.get('allow'), 'POST')

    const crossOrigin = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ url: `http://127.0.0.1:${upstream.port}/v1/chat/completions`, body: {} }),
    })
    assert.equal(crossOrigin.status, 403)

    const wrongType = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)

    const metadata = await proxy({ url: 'http://169.254.169.254/latest/meta-data/', body: {} })
    assert.equal(metadata.status, 400)

    const invalid = await proxy({ url: 'file:///etc/passwd', body: {} })
    assert.equal(invalid.status, 400)
    assert.equal(upstream.calls.length, 0)
  } finally {
    await close(server)
    await close(upstream.server)
  }
})

test('proxy reports upstream HTTP errors with status and body preserved', async () => {
  const upstream = http.createServer((_req, res) => {
    res.statusCode = 401
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
  })
  const upstreamPort = await listen(upstream)
  const server = createServer({ root: ROOT })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const response = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        headers: { Authorization: 'Bearer bad' },
        body: { model: 'x', messages: [] },
      }),
    })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: { message: 'invalid api key' } })
  } finally {
    await close(server)
    await close(upstream)
  }
})

test('proxy parsers and no-proxy rules handle Windows, macOS, env and loopback hosts', () => {
  const winSingle = parseWindowsProxyOutput([
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:10808',
    '    ProxyOverride    REG_SZ    <local>;localhost;127.*;*.corp.internal',
  ].join('\r\n'))
  assert.equal(winSingle.enabled, true)
  assert.equal(winSingle.http.href, 'http://127.0.0.1:10808/')
  assert.equal(winSingle.https.href, 'http://127.0.0.1:10808/')
  assert.match(winSingle.noProxy, /127\.\*/)

  const winSplit = parseWindowsProxyOutput([
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891',
  ].join('\r\n'))
  assert.equal(winSplit.enabled, true)
  assert.equal(winSplit.http.href, 'http://127.0.0.1:7890/')
  assert.equal(winSplit.socks.href, 'socks5://127.0.0.1:7891')

  const winDisabled = parseWindowsProxyOutput('    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7890')
  assert.equal(winDisabled.enabled, false)

  const mac = parseMacProxyOutput([
    '<dictionary> {',
    '  HTTPEnable : 1',
    '  HTTPPort : 7890',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7890',
    '  HTTPSProxy : 127.0.0.1',
    '  SOCKSEnable : 1',
    '  SOCKSPort : 7891',
    '  SOCKSProxy : 127.0.0.1',
    '  ExceptionsList : <array> {',
    '    0 : *.local',
    '    1 : api.internal.test',
    '  }',
    '}',
  ].join('\n'))
  assert.equal(mac.enabled, true)
  assert.equal(mac.https.href, 'http://127.0.0.1:7890/')
  assert.equal(mac.socks.href, 'socks5://127.0.0.1:7891')
  assert.equal(matchesNoProxy('https://api.internal.test/v1', mac.noProxy), true)
  assert.equal(matchesNoProxy('https://api.deepseek.com/v1', mac.noProxy), false)

  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('api.deepseek.com'), false)
  assert.equal(matchesNoProxy('http://localhost:11434/v1', ''), true)
  assert.equal(matchesNoProxy('https://sub.corp.internal/v1', winSingle.noProxy), true)
  assert.equal(normalizeProxyUrl('direct'), null)
  assert.equal(normalizeProxyUrl('127.0.0.1:7890').href, 'http://127.0.0.1:7890/')
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:10808').href, 'socks5://127.0.0.1:10808')
})

test('proxy forwards through an HTTP upstream proxy when configured', async () => {
  const upstream = await startMockUpstream()
  const proxyHits = []
  const mockHttpProxy = http.createServer((req, res) => {
    proxyHits.push(req.url)
    const target = new URL(req.url)
    const out = http.request({
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: target.pathname + target.search,
      headers: req.headers,
    }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers)
      upRes.pipe(res)
    })
    req.pipe(out)
  })
  const proxyPort = await listen(mockHttpProxy)
  const server = createServer({
    root: ROOT,
    upstreamProxy: `http://127.0.0.1:${proxyPort}`,
    allowLoopbackProxy: true,
  })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const response = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        url: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
        headers: { Authorization: 'Bearer test-key' },
        body: { model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] },
      }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-galtrans-route'), 'proxy')
    assert.equal(proxyHits.length, 1)
    const data = await response.json()
    assert.equal(data.choices[0].message.content, '[{"id":0,"text":"译文"}]')
  } finally {
    await close(server)
    await close(mockHttpProxy)
    await close(upstream.server)
  }
})

test('proxy forwards through a SOCKS5 upstream proxy when configured', async () => {
  const upstream = await startMockUpstream()
  let socksConnections = 0
  const mockSocks5 = net.createServer(client => {
    client.on('error', () => {})
    let stage = 0
    let buf = Buffer.alloc(0)
    client.on('data', chunk => {
      if (stage === 2) return
      buf = Buffer.concat([buf, chunk])
      if (stage === 0 && buf.length >= 2) {
        const nMethods = buf[1]
        if (buf.length < 2 + nMethods) return
        buf = buf.subarray(2 + nMethods)
        stage = 1
        client.write(Buffer.from([0x05, 0x00]))
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3]
        assert.equal(atyp, 0x03)
        const hostLen = buf[4]
        if (buf.length < 5 + hostLen + 2) return
        const host = buf.subarray(5, 5 + hostLen).toString('utf8')
        const targetPort = buf.readUInt16BE(5 + hostLen)
        const rest = buf.subarray(5 + hostLen + 2)
        stage = 2
        socksConnections += 1
        const remote = net.connect(targetPort, host, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (rest.length > 0) remote.write(rest)
          client.pipe(remote)
          remote.pipe(client)
        })
        remote.on('error', () => client.destroy())
      }
    })
  })
  const socksPort = await new Promise((resolve, reject) => {
    mockSocks5.once('error', reject)
    mockSocks5.listen(0, '127.0.0.1', () => resolve(mockSocks5.address().port))
  })
  const server = createServer({
    root: ROOT,
    upstreamProxy: `socks5://127.0.0.1:${socksPort}`,
    allowLoopbackProxy: true,
  })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const response = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        url: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
        headers: { Authorization: 'Bearer test-key' },
        body: { model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] },
      }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-galtrans-route'), 'proxy')
    assert.equal(socksConnections, 1)
    const data = await response.json()
    assert.equal(data.choices[0].message.content, '[{"id":0,"text":"译文"}]')
  } finally {
    await close(server)
    await new Promise(resolve => mockSocks5.close(() => resolve()))
    await close(upstream.server)
  }
})

test('proxy automatically falls back to direct when the configured proxy is unreachable', async () => {
  const upstream = await startMockUpstream()
  // Grab an unused port so connecting to it immediately fails with ECONNREFUSED.
  const deadProbe = net.createServer()
  const deadPort = await new Promise(resolve => deadProbe.listen(0, '127.0.0.1', () => resolve(deadProbe.address().port)))
  await new Promise(resolve => deadProbe.close(() => resolve()))

  const server = createServer({
    root: ROOT,
    upstreamProxy: `http://127.0.0.1:${deadPort}`,
    allowLoopbackProxy: true,
  })
  const port = await listen(server)
  try {
    const base = `http://127.0.0.1:${port}`
    const response = await fetch(base + '/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        url: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
        headers: { Authorization: 'Bearer test-key' },
        body: { model: 'mock-model', messages: [{ role: 'user', content: 'fallback' }] },
      }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-galtrans-route'), 'direct')
    const data = await response.json()
    assert.equal(data.choices[0].message.content, '[{"id":0,"text":"译文"}]')
  } finally {
    await close(server)
    await close(upstream.server)
  }
})
