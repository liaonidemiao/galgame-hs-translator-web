/* Galgame HS Translator — browser application (classic script, no build step). */
(function () {
  'use strict'

  const core = window.GalTransCore
  if (!core) {
    window.addEventListener('DOMContentLoaded', function () {
      document.body.textContent = '核心脚本 src/core.js 未加载，请确认文件完整。'
    })
    return
  }

  const $ = id => document.getElementById(id)
  const STORAGE_KEY = 'galtrans.settings.v1'
  const SESSION_KEY = 'galtrans.session-api-key'
  const THEME_KEY = 'galtrans.theme.v1'
  const MAX_BATCH_CHARS = 8000
  const REQUEST_TIMEOUT_MS = 180000
  const FATAL_STATUSES = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422])
  const THEMES = [
    { id: 'auto', label: '自动', icon: '◐' },
    { id: 'light', label: '浅色', icon: '☀' },
    { id: 'dark', label: '深色', icon: '☾' },
  ]

  const DEFAULT_SETTINGS = {
    provider: 'deepseek',
    endpoint: core.getProviderPreset('deepseek').endpoint,
    model: 'deepseek-chat',
    apiKey: '',
    rememberKey: false,
    requestMode: 'auto',
    proxyUrl: '/api/proxy',
    extraHeaders: '',
    extraBody: '',
    sourceLanguage: 'auto',
    targetLanguage: 'zh-CN',
    style: 'natural',
    customStyle: '',
    glossaryText: '',
    concurrency: 3,
    batchLines: 12,
    retries: 2,
  }

  const STORED_FIELDS = Object.keys(DEFAULT_SETTINGS).filter(key => key !== 'apiKey')
  const S = {
    settings: { ...DEFAULT_SETTINGS },
    running: false,
    testing: false,
    errorsCollapsed: false,
    runId: 0,
    abortController: null,
    testController: null,
    resultLines: [],
    errors: [],
    progressDone: 0,
    progressTotal: 0,
    localProxyAvailable: null,
    lastRouteLabel: '',
  }

  let toastTimer = null
  let saveTimer = null
  let localProxyProbePromise = null

  function normalizeRequestMode(value) {
    if (value === 'direct' || value === 'proxy' || value === 'auto') return value
    return 'auto'
  }

  async function detectLocalProxy() {
    if (window.location.protocol === 'file:') {
      S.localProxyAvailable = false
      return false
    }
    if (S.localProxyAvailable !== null) return S.localProxyAvailable
    if (localProxyProbePromise) return localProxyProbePromise
    localProxyProbePromise = (async function () {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2000)
      try {
        const res = await fetch('/healthz', {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!res.ok) {
          S.localProxyAvailable = false
          return false
        }
        const data = await res.json().catch(() => null)
        S.localProxyAvailable = Boolean(data && data.ok && data.proxy !== false)
        return S.localProxyAvailable
      } catch {
        S.localProxyAvailable = false
        return false
      } finally {
        clearTimeout(timer)
        localProxyProbePromise = null
      }
    })()
    return localProxyProbePromise
  }

  function clampInt(value, fallback, min, max) {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, Math.floor(number)))
  }

  function showToast(message) {
    const el = $('toast')
    if (!el) return
    el.textContent = message
    el.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200)
  }

  function setApiStatus(message, kind) {
    const el = $('apiStatus')
    if (!el) return
    el.textContent = message || ''
    el.className = 'api-status' + (kind ? ' ' + kind : '')
  }

  function setRouteChip(text, title) {
    const el = $('routeChip')
    if (!el) return
    el.textContent = text
    el.title = title || ''
  }

  function setProgress(done, total, state) {
    S.progressDone = done
    S.progressTotal = total
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
    const fill = $('progressFill')
    const bar = $('progressBar')
    fill.style.width = pct + '%'
    $('progressPercent').textContent = pct + '%'
    bar.setAttribute('aria-valuenow', String(pct))
    bar.classList.toggle('done', state === 'done')
    bar.classList.toggle('error', state === 'error')
    let text = '等待原文'
    if (state === 'running') text = '翻译中 · ' + done + ' / ' + total + ' 段'
    else if (state === 'done') text = '已完成 · ' + total + ' 段'
    else if (state === 'cancelled') text = '已取消 · 保留 ' + done + ' / ' + total + ' 段'
    else if (state === 'error') text = '已停止 · ' + done + ' / ' + total + ' 段'
    $('progressText').textContent = text
  }

  function makeFatal(message) {
    const error = new Error(message)
    error.fatal = true
    return error
  }

  function createAbortError() {
    return new DOMException('Aborted', 'AbortError')
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) throw createAbortError()
  }

  function isAbortError(error, signal) {
    return Boolean((signal && signal.aborted) || (error && error.name === 'AbortError'))
  }

  function createRequestSignal(parentSignal, timeoutMs) {
    const controller = new AbortController()
    let timedOut = false
    const onParentAbort = function () {
      controller.abort(parentSignal.reason)
    }
    if (parentSignal.aborted) controller.abort(parentSignal.reason)
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(function () {
      timedOut = true
      controller.abort(new DOMException('Request timed out', 'TimeoutError'))
    }, timeoutMs)
    return {
      signal: controller.signal,
      timedOut: function () { return timedOut },
      dispose: function () {
        clearTimeout(timer)
        parentSignal.removeEventListener('abort', onParentAbort)
      },
    }
  }

  function readApiErrorMessage(data, fallbackText) {
    if (data && typeof data === 'object') {
      const error = data.error
      if (typeof error === 'string') return error.slice(0, 600)
      if (error && typeof error.message === 'string') return error.message.slice(0, 600)
      if (typeof data.message === 'string') return data.message.slice(0, 600)
      if (typeof data.detail === 'string') return data.detail.slice(0, 600)
    }
    if (typeof data === 'string') return data.slice(0, 600)
    return String(fallbackText || '').trim().slice(0, 600)
  }

  function buildHeaders(settings) {
    const headers = {}
    const setHeader = function (name, value) {
      const lower = name.toLowerCase()
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing]
      }
      headers[name] = String(value)
    }
    setHeader('Content-Type', 'application/json')
    setHeader('Accept', 'application/json')
    if (settings.apiKey.trim()) setHeader('Authorization', 'Bearer ' + settings.apiKey.trim())
    const extra = core.parseJsonObjectInput(settings.extraHeaders, '额外请求头')
    for (const [name, value] of Object.entries(extra)) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
        throw makeFatal('额外请求头名称不合法：' + name)
      }
      setHeader(name, value)
    }
    return headers
  }

  async function performSingleRequest(mode, prepared, settings, parentSignal) {
    const requestSignal = createRequestSignal(parentSignal, REQUEST_TIMEOUT_MS)
    try {
      let response
      try {
        if (mode === 'proxy') {
          const proxyUrl = settings.proxyUrl || '/api/proxy'
          response = await fetch(proxyUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              url: prepared.endpoint,
              headers: prepared.headers,
              body: prepared.body,
              networkMode: 'auto',
            }),
            signal: requestSignal.signal,
          })
        } else {
          response = await fetch(prepared.endpoint, {
            method: 'POST',
            headers: prepared.headers,
            body: JSON.stringify(prepared.body),
            signal: requestSignal.signal,
          })
        }
      } catch (error) {
        if (error && error.fatal) throw error
        if (parentSignal.aborted) throw createAbortError()
        if (requestSignal.timedOut()) {
          const err = new Error('API 请求超时（' + REQUEST_TIMEOUT_MS / 1000 + ' 秒）')
          err.canFallback = true
          throw err
        }
        if (mode === 'proxy') {
          const err = makeFatal('无法连接本地代理：请确认已运行 npm start，并通过 http://127.0.0.1:8787 打开本页。')
          err.proxyUnavailable = true
          err.canFallback = true
          throw err
        }
        const err = makeFatal(
          '网络请求失败：' + (error && error.message ? error.message : 'Failed to fetch') +
          '。可能是系统代理拦截、节点不通或跨域（CORS）限制；建议运行 npm start 并通过 http://127.0.0.1:8787 打开本页以启用自动网络适配。',
        )
        err.canFallback = true
        throw err
      }

      let text
      try {
        text = await response.text()
      } catch (error) {
        if (parentSignal.aborted) throw createAbortError()
        if (requestSignal.timedOut()) throw new Error('读取 API 响应超时')
        throw new Error('读取 API 响应失败：' + (error && error.message ? error.message : '未知错误'))
      }

      let data = null
      try { data = JSON.parse(text) } catch { /* handled below */ }

      if (!response.ok) {
        const detail = data ? readApiErrorMessage(data, '') : text.trim().slice(0, 600)
        const error = new Error('HTTP ' + response.status + (detail ? '：' + detail : ''))
        error.status = response.status
        error.fatal = FATAL_STATUSES.has(response.status)
        if (mode === 'proxy' && (response.status === 404 || response.status === 405)) {
          error.proxyUnavailable = true
          error.canFallback = true
        }
        throw error
      }
      if (!data) {
        throw new Error('API 返回的不是合法 JSON：' + text.trim().slice(0, 180))
      }

      if (mode === 'proxy') {
        const routeKind = response.headers.get('x-galtrans-route')
        S.lastRouteLabel = routeKind === 'proxy'
          ? '本地中转·代理'
          : routeKind === 'direct'
            ? '本地中转·直连'
            : '本地中转'
      } else {
        S.lastRouteLabel = '浏览器直连'
      }
      return core.extractChatContent(data)
    } finally {
      requestSignal.dispose()
    }
  }

  async function requestChat(settings, options, parentSignal) {
    throwIfAborted(parentSignal)
    let prepared
    try {
      const endpoint = core.normalizeChatEndpoint(settings.endpoint)
      const headers = buildHeaders(settings)
      const extraBody = core.parseJsonObjectInput(settings.extraBody, '额外请求参数')
      const body = core.buildChatBody({
        model: settings.model,
        system: options.system,
        user: options.user,
        messages: options.messages,
        extraBody,
      })
      prepared = { endpoint, headers, body }
    } catch (error) {
      if (error && error.fatal) throw error
      throw makeFatal(error && error.message ? error.message : 'API 配置无效')
    }

    const mode = normalizeRequestMode(settings.requestMode)
    const isFile = window.location.protocol === 'file:'
    if (mode === 'proxy' && isFile) {
      throw makeFatal('当前是 file:// 页面，无法使用本地代理。请在项目目录运行 npm start 后打开 http://127.0.0.1:8787 。')
    }

    if (mode === 'direct' || (mode === 'auto' && isFile)) {
      return performSingleRequest('direct', prepared, settings, parentSignal)
    }
    if (mode === 'proxy') {
      return performSingleRequest('proxy', prepared, settings, parentSignal)
    }

    // Auto mode on http(s)://: prefer local /api/proxy (handles system/env proxy + direct fallback + CORS),
    // and fall back seamlessly to browser direct on static hosting (or vice versa).
    const hasLocalProxy = await detectLocalProxy()
    const order = hasLocalProxy ? ['proxy', 'direct'] : ['direct', 'proxy']
    let firstError = null
    for (let index = 0; index < order.length; index += 1) {
      const candidate = order[index]
      try {
        return await performSingleRequest(candidate, prepared, settings, parentSignal)
      } catch (error) {
        if (isAbortError(error, parentSignal)) throw error
        if (candidate === 'proxy' && error && error.proxyUnavailable) {
          S.localProxyAvailable = false
        }
        const canRetryAlternate = index === 0 && error && (error.canFallback || (candidate === 'proxy' && error.status === 502))
        if (!canRetryAlternate) throw error
        firstError = error
      }
    }
    throw firstError
  }

  function providerPromptOptions(settings) {
    return {
      targetLanguage: settings.targetLanguage,
      sourceLanguage: settings.sourceLanguage,
      style: settings.style,
      customStyle: settings.customStyle,
    }
  }

  async function requestBatch(batch, settings, signal, feedback) {
    const ids = batch.items.map(item => item.index)
    const options = providerPromptOptions(settings)
    const system = core.buildSystemPrompt(options)
    let user = core.buildUserPrompt({
      ...options,
      items: batch.items,
      glossary: settings.glossary,
      contextBefore: batch.contextBefore,
      contextAfter: batch.contextAfter,
    })
    if (feedback) user = core.retryPrompt(user, feedback)
    const raw = await requestChat(settings, { system, user }, signal)
    return core.parseModelTranslations(raw, ids)
  }

  async function translateBatch(batch, settings, signal) {
    const values = new Map()
    let lastError = null
    for (let attempt = 0; attempt <= settings.retries; attempt += 1) {
      throwIfAborted(signal)
      try {
        const parsed = await requestBatch(
          batch,
          settings,
          signal,
          attempt > 0 ? (lastError && lastError.message) || '格式错误或输出不完整' : '',
        )
        for (const [id, text] of parsed.values) values.set(String(id), text)
        if (parsed.missing.length === 0) return { values, errors: [] }
        lastError = new Error(core.parseShortfall(parsed))
      } catch (error) {
        if (isAbortError(error, signal) || (error && error.fatal)) throw error
        lastError = error
      }
    }

    const errors = []
    const missing = batch.items.filter(item => !values.has(String(item.index)))
    const skipSingleFallback = lastError && lastError.status === 429
    if (batch.items.length > 1 && !skipSingleFallback) {
      for (const item of missing) {
        throwIfAborted(signal)
        try {
          const parsed = await requestBatch(
            { items: [item], contextBefore: batch.contextBefore, contextAfter: batch.contextAfter },
            settings,
            signal,
            '',
          )
          const value = parsed.values.get(String(item.index))
          if (value) values.set(String(item.index), value)
          else errors.push({ index: item.index, message: (lastError && lastError.message) || '该行没有可用译文' })
        } catch (error) {
          if (isAbortError(error, signal) || (error && error.fatal)) throw error
          errors.push({ index: item.index, message: (error && error.message) || '翻译失败' })
        }
      }
    } else {
      for (const item of missing) {
        errors.push({ index: item.index, message: (lastError && lastError.message) || '该行没有可用译文' })
      }
    }
    return { values, errors }
  }

  function dedupeErrors(errors) {
    const seen = new Set()
    const unique = []
    for (const error of errors) {
      if (!error || !Number.isInteger(error.index) || seen.has(error.index)) continue
      seen.add(error.index)
      unique.push({ index: error.index, message: error.message || '翻译失败' })
    }
    return unique.sort((left, right) => left.index - right.index)
  }

  function markMissingPlaceholders(sourceLines) {
    for (const error of S.errors) {
      const index = error.index
      if (index >= 0 && index < sourceLines.length && sourceLines[index].trim() && !S.resultLines[index]) {
        S.resultLines[index] = '［未翻译］'
      }
    }
  }

  function setApiStatusForConfigError(error) {
    setApiStatus(error && error.message ? error.message : '配置无效', 'error')
  }

  function validateSettings(settings) {
    core.normalizeChatEndpoint(settings.endpoint)
    if (!settings.model.trim()) throw new Error('请填写模型 ID')
    core.parseJsonObjectInput(settings.extraHeaders, '额外请求头')
    core.parseJsonObjectInput(settings.extraBody, '额外请求参数')
    if (settings.requestMode === 'proxy' && window.location.protocol === 'file:') {
      throw new Error('当前是 file:// 页面，无法使用本地代理。请运行 npm start 后打开 http://127.0.0.1:8787 。')
    }
  }

  function readSettingsFromForm() {
    const sourceValue = $('sourceLanguage').value
    const targetValue = $('targetLanguage').value
    const styleValue = $('style').value
    return {
      provider: core.PROVIDERS.some(item => item.id === $('provider').value) ? $('provider').value : 'custom',
      endpoint: $('endpoint').value.trim(),
      model: $('model').value.trim(),
      apiKey: $('apiKey').value,
      rememberKey: $('rememberKey').checked,
      requestMode: normalizeRequestMode($('requestMode').value),
      proxyUrl: $('proxyUrl').value.trim() || '/api/proxy',
      extraHeaders: $('extraHeaders').value.trim(),
      extraBody: $('extraBody').value.trim(),
      sourceLanguage: core.SOURCE_LANGUAGES.some(item => item.id === sourceValue) ? sourceValue : 'auto',
      targetLanguage: core.TARGET_LANGUAGES.some(item => item.id === targetValue) ? targetValue : 'zh-CN',
      style: core.STYLE_OPTIONS.some(item => item.id === styleValue) ? styleValue : 'natural',
      customStyle: $('customStyle').value,
      glossaryText: $('glossary').value,
      glossary: core.parseGlossaryText($('glossary').value),
      concurrency: clampInt($('concurrency').value, 3, 1, 16),
      batchLines: clampInt($('batchLines').value, 12, 1, 40),
      retries: clampInt($('retries').value, 2, 0, 5),
    }
  }

  function loadSettings() {
    const stored = {}
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) Object.assign(stored, parsed)
      }
    } catch { /* localStorage may be blocked on file:// or in private mode */ }
    const settings = { ...DEFAULT_SETTINGS }
    for (const field of STORED_FIELDS) {
      const fallback = DEFAULT_SETTINGS[field]
      if (typeof fallback === 'string' && typeof stored[field] === 'string') settings[field] = stored[field]
      else if (typeof fallback === 'number' && Number.isFinite(Number(stored[field]))) settings[field] = Number(stored[field])
      else if (typeof fallback === 'boolean' && typeof stored[field] === 'boolean') settings[field] = stored[field]
    }
    if (!core.PROVIDERS.some(item => item.id === settings.provider)) settings.provider = 'deepseek'
    if (!core.STYLE_OPTIONS.some(item => item.id === settings.style)) settings.style = 'natural'
    if (!core.SOURCE_LANGUAGES.some(item => item.id === settings.sourceLanguage)) settings.sourceLanguage = 'auto'
    if (!core.TARGET_LANGUAGES.some(item => item.id === settings.targetLanguage)) settings.targetLanguage = 'zh-CN'
    settings.requestMode = normalizeRequestMode(settings.requestMode)
    settings.concurrency = clampInt(settings.concurrency, 3, 1, 16)
    settings.batchLines = clampInt(settings.batchLines, 12, 1, 40)
    settings.retries = clampInt(settings.retries, 2, 0, 5)
    if (settings.rememberKey && typeof stored.apiKey === 'string') settings.apiKey = stored.apiKey
    if (!settings.rememberKey) {
      try { settings.apiKey = window.sessionStorage.getItem(SESSION_KEY) || '' } catch { settings.apiKey = '' }
    }
    return settings
  }

  function saveSettings(settings) {
    try {
      const payload = {}
      for (const field of STORED_FIELDS) payload[field] = settings[field]
      payload.apiKey = settings.rememberKey ? settings.apiKey : ''
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
    } catch { /* storage can be unavailable */ }
    try {
      if (settings.rememberKey) window.sessionStorage.removeItem(SESSION_KEY)
      else window.sessionStorage.setItem(SESSION_KEY, settings.apiKey)
    } catch { /* ignore */ }
  }

  function saveSettingsNow() {
    clearTimeout(saveTimer)
    S.settings = readSettingsFromForm()
    saveSettings(S.settings)
  }

  function scheduleSettingsSave() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(function () {
      S.settings = readSettingsFromForm()
      saveSettings(S.settings)
    }, 180)
  }

  function applySettingsToForm(settings) {
    $('provider').value = settings.provider
    $('endpoint').value = settings.endpoint
    $('model').value = settings.model
    $('apiKey').value = settings.apiKey
    $('rememberKey').checked = settings.rememberKey
    $('requestMode').value = settings.requestMode
    $('proxyUrl').value = settings.proxyUrl
    $('extraHeaders').value = settings.extraHeaders
    $('extraBody').value = settings.extraBody
    $('sourceLanguage').value = settings.sourceLanguage
    $('targetLanguage').value = settings.targetLanguage
    $('style').value = settings.style
    $('customStyle').value = settings.customStyle
    $('glossary').value = settings.glossaryText
    $('concurrency').value = settings.concurrency
    $('batchLines').value = settings.batchLines
    $('retries').value = settings.retries
    refreshModelPresets()
    syncDerivedUi()
  }

  function fillSelect(element, options) {
    element.replaceChildren()
    for (const option of options) {
      const el = document.createElement('option')
      el.value = option.id
      el.textContent = option.label
      element.appendChild(el)
    }
  }

  function refreshModelPresets() {
    const preset = core.getProviderPreset($('provider').value)
    const list = $('modelPresets')
    list.replaceChildren()
    for (const model of preset.models) {
      const option = document.createElement('option')
      option.value = model
      list.appendChild(option)
    }
  }

  function updateGlossaryCount() {
    const count = core.parseGlossaryText($('glossary').value).length
    $('glossaryCount').textContent = count + ' 条'
  }

  function updateHints() {
    const isFile = window.location.protocol === 'file:'
    const mode = normalizeRequestMode($('requestMode').value)
    let message = ''
    if (mode === 'proxy' && isFile) {
      message = 'file:// 页面无法使用本地代理：请在项目目录运行 npm start，再打开 http://127.0.0.1:8787 。'
    } else if (isFile) {
      message = '当前是 file:// 直接打开：仅能使用浏览器直连。如遇系统代理不通或 CORS 拦截，请运行 npm start 后打开 http://127.0.0.1:8787 启用自动代理/直连切换。'
    } else if (mode === 'proxy') {
      message = '本地代理已启用：请求由本地服务器转发，自动识别系统/环境代理并在代理与直连间回退。'
    } else if (mode === 'direct') {
      message = '当前为仅浏览器直连：若开着系统代理或遇到跨域（CORS）问题，建议切换为“自动适配”。'
    }
    $('corsHint').textContent = message
    $('corsHint').hidden = !message
  }

  function syncDerivedUi() {
    $('customStyleField').hidden = $('style').value !== 'custom'
    $('proxyUrlField').hidden = $('requestMode').value !== 'proxy'
    updateGlossaryCount()
    updateHints()
    const preset = core.getProviderPreset($('provider').value)
    $('providerHint').textContent = $('provider').value === 'custom'
      ? '填写兼容接口使用的模型 ID'
      : preset.name + ' 的示例模型，可手动修改'
  }

  function hasOutput() {
    return S.resultLines.some(line => typeof line === 'string' && line.trim() !== '')
  }

  function getOutputText() {
    return S.resultLines.join('\n')
  }

  function renderOutputs() {
    const sourceLines = core.splitSourceLines($('sourceText').value)
    const chars = sourceLines.reduce((sum, line) => sum + line.length, 0)
    $('sourceMeta').textContent = sourceLines.length + ' 行 · ' + chars + ' 字'
    $('outputText').value = getOutputText()
    const filled = S.resultLines.filter(line => typeof line === 'string' && line.trim() && line !== '［未翻译］').length
    let meta = '尚未翻译'
    if (S.running) meta = '翻译中 · 已返回 ' + filled + ' 段'
    else if (S.resultLines.length > 0 && (filled > 0 || S.errors.length > 0)) {
      meta = filled + ' 段已返回' + (S.errors.length ? ' · ' + S.errors.length + ' 行待重试' : '')
    }
    $('outputMeta').textContent = meta
    renderControls()
  }

  function renderControls() {
    const sourceEmpty = $('sourceText').value.trim() === ''
    $('startBtn').disabled = S.running || sourceEmpty
    $('startLabel').textContent = S.running ? '翻译中…' : '开始翻译'
    $('startBtn').querySelector('.btn-icon').textContent = S.running ? '…' : '▶'
    $('cancelBtn').hidden = !S.running
    $('retryFailedBtn').hidden = S.running || S.errors.length === 0
    $('retryFailedBtn').disabled = S.running || S.errors.length === 0
    $('sourceText').disabled = S.running
    $('sampleBtn').disabled = S.running
    $('loadFileBtn').disabled = S.running
    $('clearSourceBtn').disabled = S.running
    $('clearSourceBtn').hidden = false
    $('testApiBtn').disabled = S.running || S.testing
    $('testApiBtn').textContent = S.testing ? '测试中…' : '测试连接'
    const outputReady = hasOutput()
    $('copyBtn').disabled = !outputReady || S.running
    $('downloadTxtBtn').disabled = !outputReady || S.running
    $('downloadJsonlBtn').disabled = !outputReady || S.running
    if (!S.running && S.errors.length === 0) $('errorCard').hidden = true
  }

  function renderErrors() {
    const sorted = dedupeErrors(S.errors)
    S.errors = sorted
    const card = $('errorCard')
    if (sorted.length === 0 || S.errorsCollapsed) {
      card.hidden = true
      return
    }
    card.hidden = false
    $('errorTitle').textContent = sorted.length + ' 行没有拿到译文'
    const list = $('errorList')
    list.replaceChildren()
    const shown = sorted.slice(0, 200)
    for (const error of shown) {
      const item = document.createElement('li')
      const line = document.createElement('span')
      line.className = 'error-line'
      line.textContent = '第 ' + (error.index + 1) + ' 行'
      const message = document.createElement('span')
      message.className = 'error-msg'
      message.textContent = error.message
      item.append(line, message)
      list.appendChild(item)
    }
    if (sorted.length > shown.length) {
      const more = document.createElement('li')
      const message = document.createElement('span')
      message.className = 'error-msg'
      message.textContent = '还有 ' + (sorted.length - shown.length) + ' 条错误未展开。重试失败行时仍会一并处理。'
      more.appendChild(message)
      list.appendChild(more)
    }
  }

  function renderAll() {
    renderOutputs()
    renderErrors()
    renderControls()
  }

  function resetResultState() {
    S.resultLines = []
    S.errors = []
    S.errorsCollapsed = false
    setRouteChip('自动选择模型')
    setProgress(0, 0, 'idle')
  }

  function setSourceText(value) {
    if (S.running) return
    $('sourceText').value = value
    resetResultState()
    renderAll()
  }

  function extractImportedLines(raw, filename) {
    const name = String(filename || '').toLowerCase()
    const compact = function (item) {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object') return String(item == null ? '' : item)
      return String(item.text ?? item.source ?? item.ja ?? item.orig ?? item.original ?? item.content ?? '')
    }
    if (/\.jsonl$/i.test(name)) {
      const lines = []
      for (const row of raw.split(/\r?\n/)) {
        if (!row.trim()) continue
        try { lines.push(compact(JSON.parse(row))) } catch { lines.push(row) }
      }
      return lines
    }
    if (/\.json$/i.test(name)) {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) return parsed.map(compact)
      } catch { /* fall through to plain lines */ }
    }
    return core.splitSourceLines(raw)
  }

  async function loadFile(file) {
    if (!file || S.running) return
    try {
      const raw = await file.text()
      const lines = extractImportedLines(raw, file.name)
      if (lines.length === 0) {
        showToast('文件中没有可读取的文本行。')
        return
      }
      setSourceText(lines.join('\n'))
      showToast('已载入 ' + file.name + '（' + lines.length + ' 行）')
    } catch (error) {
      showToast('读取文件失败：' + (error && error.message ? error.message : '未知错误'))
    }
  }

  function downloadText(filename, text, type) {
    const blob = new Blob([text], { type: type || 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function copyOutput() {
    const text = getOutputText()
    if (!text.trim()) return
    try {
      await navigator.clipboard.writeText(text)
      showToast('已复制译文到剪贴板。')
    } catch {
      const output = $('outputText')
      output.focus()
      output.select()
      try {
        if (document.execCommand('copy')) showToast('已复制译文到剪贴板。')
        else showToast('复制失败，请手动选中译文后复制。')
      } catch {
        showToast('复制失败，请手动选中译文后复制。')
      }
    }
  }

  async function testConnection() {
    if (S.testing) return
    let settings
    try {
      settings = readSettingsFromForm()
      saveSettingsNow()
      validateSettings(settings)
    } catch (error) {
      setApiStatusForConfigError(error)
      showToast(error && error.message ? error.message : 'API 配置无效')
      return
    }
    S.testing = true
    const controller = new AbortController()
    S.testController = controller
    renderControls()
    setApiStatus('正在测试连接…', 'pending')
    const started = performance.now()
    try {
      const reply = await requestChat(settings, {
        system: 'You are a connection test. Reply with exactly: OK',
        user: 'ping',
      }, controller.signal)
      if (controller.signal.aborted) return
      const ms = Math.round(performance.now() - started)
      const preview = String(reply).trim().replace(/\s+/g, ' ').slice(0, 60)
      const routeSuffix = S.lastRouteLabel ? ' · ' + S.lastRouteLabel : ''
      setApiStatus('连接成功（' + ms + ' ms' + routeSuffix + '）：' + settings.model + (preview ? ' · ' + preview : ''), 'ok')
    } catch (error) {
      if (controller.signal.aborted) return
      setApiStatus('连接失败：' + (error && error.message ? error.message : '未知错误'), 'error')
    } finally {
      if (S.testController === controller) {
        S.testing = false
        S.testController = null
        renderControls()
      }
    }
  }

  async function runTranslation(indices) {
    if (S.running) return
    let settings
    try {
      settings = readSettingsFromForm()
      saveSettingsNow()
      validateSettings(settings)
    } catch (error) {
      setApiStatusForConfigError(error)
      showToast(error && error.message ? error.message : 'API 配置无效')
      return
    }

    const sourceLines = core.splitSourceLines($('sourceText').value)
    const only = Array.isArray(indices) ? [...new Set(indices)] : null
    const batches = core.buildBatches(sourceLines, {
      maxLines: settings.batchLines,
      maxChars: MAX_BATCH_CHARS,
      indices: only || undefined,
    })
    if (batches.length === 0) {
      showToast('请先输入原文。')
      return
    }
    if (S.resultLines.length !== sourceLines.length) S.resultLines = sourceLines.map(() => '')

    if (only) {
      const onlySet = new Set(only)
      for (const index of only) {
        if (index >= 0 && index < S.resultLines.length) S.resultLines[index] = ''
      }
      S.errors = S.errors.filter(error => !onlySet.has(error.index))
    } else {
      S.resultLines = sourceLines.map(() => '')
      S.errors = []
    }
    S.errorsCollapsed = false

    S.runId += 1
    const runId = S.runId
    const controller = new AbortController()
    S.abortController = controller
    S.running = true
    S.errors = dedupeErrors(S.errors)
    setRouteChip(settings.model, settings.provider + ' · ' + settings.model + ' · ' + settings.endpoint)
    renderAll()

    let cursor = 0
    let done = 0
    let fatalError = null
    const total = batches.reduce((sum, batch) => sum + batch.items.length, 0)
    const targetIndices = batches.flatMap(batch => batch.items.map(item => item.index))
    setProgress(0, total, 'running')

    const worker = async function () {
      while (true) {
        if (controller.signal.aborted || S.runId !== runId) return
        const batch = batches[cursor]
        cursor += 1
        if (!batch) return
        try {
          const result = await translateBatch(batch, settings, controller.signal)
          if (S.runId !== runId) return
          for (const [id, text] of result.values) S.resultLines[Number(id)] = text
          if (result.errors.length > 0) S.errors.push(...result.errors)
          done += batch.items.length
          setProgress(done, total, 'running')
          renderAll()
        } catch (error) {
          if (S.runId !== runId) return
          if (controller.signal.aborted || isAbortError(error, controller.signal)) {
            if (error && error.fatal && !fatalError) fatalError = error
            return
          }
          if (error && error.fatal) {
            if (!fatalError) fatalError = error
            controller.abort(error)
            return
          }
          for (const item of batch.items) {
            S.errors.push({ index: item.index, message: (error && error.message) || '翻译失败' })
          }
          done += batch.items.length
          setProgress(done, total, 'running')
          renderAll()
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(settings.concurrency, batches.length) }, worker))
    if (S.runId !== runId) return
    S.running = false
    S.abortController = null

    if (fatalError) {
      const known = new Set(S.errors.map(error => error.index))
      for (const index of targetIndices) {
        if (sourceLines[index] && sourceLines[index].trim() && !S.resultLines[index] && !known.has(index)) {
          S.errors.push({ index, message: fatalError.message })
          known.add(index)
        }
      }
      S.errors = dedupeErrors(S.errors)
      markMissingPlaceholders(sourceLines)
      setProgress(done, total, 'error')
      setApiStatus('翻译中断：' + fatalError.message, 'error')
      renderAll()
      showToast('翻译中断：' + fatalError.message)
      return
    }

    if (controller.signal.aborted) {
      markMissingPlaceholders(sourceLines)
      setProgress(done, total, 'cancelled')
      renderAll()
      return
    }

    S.errors = dedupeErrors(S.errors)
    markMissingPlaceholders(sourceLines)
    setProgress(total, total, 'done')
    renderAll()
    if (S.errors.length > 0) showToast('翻译完成，但有 ' + S.errors.length + ' 行需要重试。')
    else showToast('翻译完成，共 ' + total + ' 段。')
  }

  function cancelTranslation() {
    if (!S.running || !S.abortController) return
    const controller = S.abortController
    const done = S.progressDone
    const total = S.progressTotal
    S.runId += 1
    S.abortController = null
    S.running = false
    controller.abort(new DOMException('Cancelled by user', 'AbortError'))
    setProgress(done, total, 'cancelled')
    renderAll()
    showToast('已取消，已完成的部分译文会保留在当前页面。')
  }

  function applyTheme(id) {
    const theme = THEMES.find(item => item.id === id) || THEMES[0]
    document.documentElement.dataset.theme = theme.id
    $('themeIcon').textContent = theme.icon
    $('themeToggle').title = '主题：' + theme.label
    $('themeToggle').setAttribute('aria-label', '切换主题，当前：' + theme.label)
    try { window.localStorage.setItem(THEME_KEY, theme.id) } catch { /* ignore */ }
  }

  function cycleTheme() {
    const current = document.documentElement.dataset.theme || 'auto'
    const index = THEMES.findIndex(item => item.id === current)
    applyTheme(THEMES[(index + 1) % THEMES.length].id)
  }

  function bindSettingsEvents() {
    const simpleIds = [
      'endpoint', 'model', 'apiKey', 'rememberKey', 'proxyUrl', 'extraHeaders', 'extraBody',
      'sourceLanguage', 'targetLanguage', 'customStyle', 'concurrency', 'batchLines', 'retries',
    ]
    for (const id of simpleIds) {
      const element = $(id)
      element.addEventListener('input', function () {
        scheduleSettingsSave()
        if (['endpoint', 'model', 'apiKey', 'rememberKey', 'proxyUrl', 'extraHeaders', 'extraBody'].includes(id)) {
          setApiStatus('', '')
        }
      })
      element.addEventListener('change', function () {
        if (id === 'concurrency' || id === 'batchLines' || id === 'retries') {
          const limits = { concurrency: [1, 16, 3], batchLines: [1, 40, 12], retries: [0, 5, 2] }
          const [min, max, fallback] = limits[id]
          element.value = String(clampInt(element.value, fallback, min, max))
        }
        saveSettingsNow()
        if (['endpoint', 'model', 'apiKey', 'rememberKey', 'proxyUrl', 'extraHeaders', 'extraBody'].includes(id)) {
          setApiStatus('', '')
        }
      })
    }
    $('provider').addEventListener('change', function () {
      const preset = core.getProviderPreset($('provider').value)
      if (preset.id !== 'custom') {
        $('endpoint').value = preset.endpoint
        $('model').value = preset.model
      }
      refreshModelPresets()
      syncDerivedUi()
      saveSettingsNow()
      setApiStatus('', '')
    })
    $('style').addEventListener('change', function () {
      syncDerivedUi()
      saveSettingsNow()
    })
    $('requestMode').addEventListener('change', function () {
      syncDerivedUi()
      saveSettingsNow()
      setApiStatus('', '')
    })
    $('glossary').addEventListener('input', function () {
      updateGlossaryCount()
      scheduleSettingsSave()
    })
    $('glossary').addEventListener('change', saveSettingsNow)
    $('rememberKey').addEventListener('change', saveSettingsNow)
    $('advancedApiToggle').addEventListener('click', function () {
      const panel = $('advancedApi')
      const nextHidden = !panel.hidden
      panel.hidden = nextHidden
      $('advancedApiToggle').setAttribute('aria-expanded', String(!nextHidden))
      $('advancedApiToggle').querySelector('span').textContent = nextHidden ? '▾' : '▴'
    })
    $('toggleKeyBtn').addEventListener('click', function () {
      const input = $('apiKey')
      const show = input.type === 'password'
      input.type = show ? 'text' : 'password'
      $('toggleKeyBtn').textContent = show ? '隐藏' : '显示'
      $('toggleKeyBtn').setAttribute('aria-label', show ? '隐藏 API Key' : '显示 API Key')
    })
  }

  function bindWorkspaceEvents() {
    $('sourceText').addEventListener('input', function () {
      if (S.running) return
      resetResultState()
      renderAll()
    })
    $('startBtn').addEventListener('click', function () { runTranslation(null) })
    $('cancelBtn').addEventListener('click', cancelTranslation)
    $('retryFailedBtn').addEventListener('click', function () {
      const indices = dedupeErrors(S.errors).map(error => error.index)
      if (indices.length > 0) runTranslation(indices)
    })
    $('sampleBtn').addEventListener('click', function () {
      if (S.running) return
      setSourceText([
        '「先輩、ずっと一緒にいてくれますか？」',
        '「当たり前だよ。……君さえよければ、ずっと隣にいる。」',
        '「うん……じゃあ、約束、ね？」',
        '「ああ。離さない。」',
      ].join('\n'))
      showToast('已载入示例文本。')
    })
    $('clearSourceBtn').addEventListener('click', function () {
      if (S.running) return
      setSourceText('')
    })
    $('loadFileBtn').addEventListener('click', function () {
      if (!S.running) $('fileInput').click()
    })
    $('fileInput').addEventListener('change', function (event) {
      const file = event.target.files && event.target.files[0]
      event.target.value = ''
      if (file) loadFile(file)
    })
    $('copyBtn').addEventListener('click', copyOutput)
    $('downloadTxtBtn').addEventListener('click', function () {
      if (hasOutput()) downloadText('galgame-translation.txt', getOutputText())
    })
    $('downloadJsonlBtn').addEventListener('click', function () {
      if (!hasOutput()) return
      const sourceLines = core.splitSourceLines($('sourceText').value)
      const rows = S.resultLines.map((translation, index) => JSON.stringify({
        index,
        source: sourceLines[index] || '',
        translation,
      }))
      downloadText('galgame-translation.jsonl', rows.join('\n') + '\n', 'application/x-ndjson;charset=utf-8')
    })
    $('dismissErrorsBtn').addEventListener('click', function () {
      S.errorsCollapsed = true
      $('errorCard').hidden = true
    })
    $('testApiBtn').addEventListener('click', testConnection)
    $('themeToggle').addEventListener('click', cycleTheme)

    const source = $('sourceText')
    const stop = function (event) { event.preventDefault(); event.stopPropagation() }
    for (const type of ['dragenter', 'dragover']) {
      source.addEventListener(type, function (event) {
        if (S.running) return
        stop(event)
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        source.classList.add('is-dragover')
      })
    }
    for (const type of ['dragleave', 'dragend']) {
      source.addEventListener(type, function () { source.classList.remove('is-dragover') })
    }
    source.addEventListener('drop', function (event) {
      stop(event)
      source.classList.remove('is-dragover')
      if (S.running) return
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]
      if (file) loadFile(file)
    })
  }

  function init() {
    fillSelect($('provider'), core.PROVIDERS.map(item => ({ id: item.id, label: item.name })))
    fillSelect($('sourceLanguage'), core.SOURCE_LANGUAGES)
    fillSelect($('targetLanguage'), core.TARGET_LANGUAGES)
    fillSelect($('style'), core.STYLE_OPTIONS)

    S.settings = loadSettings()
    applySettingsToForm(S.settings)
    let theme = 'auto'
    try { theme = window.localStorage.getItem(THEME_KEY) || 'auto' } catch { /* ignore */ }
    applyTheme(theme)

    bindSettingsEvents()
    bindWorkspaceEvents()
    setProgress(0, 0, 'idle')
    renderAll()

    window.addEventListener('pagehide', saveSettingsNow)
    window.addEventListener('beforeunload', function () {
      if (S.abortController) S.abortController.abort()
      if (S.testController) S.testController.abort()
      saveSettingsNow()
    })
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') saveSettingsNow()
    })
  }

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', init, { once: true })
  else init()
})()
