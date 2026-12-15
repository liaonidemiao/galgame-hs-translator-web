const test = require('node:test')
const assert = require('node:assert/strict')
const core = require('../src/core.js')

test('splitSourceLines normalizes newlines and drops trailing blank lines', () => {
  assert.deepEqual(core.splitSourceLines('a\r\n\r\nb\r\n'), ['a', '', 'b'])
  assert.deepEqual(core.splitSourceLines('   \n\n'), [])
  assert.deepEqual(core.splitSourceLines('a\n\n'), ['a'])
})

test('glossary parsing accepts objects, tuples, equals lines and comments', () => {
  assert.deepEqual(core.normalizeGlossary([
    { source: '雪乃', target: '雪乃' },
    ['先輩', '前辈'],
    'お兄ちゃん＝哥哥',
    { from: '雪乃', to: '雪乃' },
    { source: '', target: 'x' },
  ]), [
    { source: '雪乃', target: '雪乃' },
    { source: '先輩', target: '前辈' },
    { source: 'お兄ちゃん', target: '哥哥' },
  ])
  assert.deepEqual(core.parseGlossaryText('# 注释\nA=B\n\nC → 丙\n'), [
    { source: 'A', target: 'B' },
    { source: 'C', target: '丙' },
  ])
  assert.deepEqual(core.normalizeGlossary({ a: '甲', b: '乙' }), [
    { source: 'a', target: '甲' },
    { source: 'b', target: '乙' },
  ])
})

test('buildBatches keeps original indices, skips blanks and includes surrounding context', () => {
  const lines = ['before', 'one', '', 'two', 'three', 'after']
  const batches = core.buildBatches(lines, { maxLines: 2, maxChars: 1000 })
  assert.deepEqual(batches.map(batch => batch.items), [
    [{ index: 0, text: 'before' }, { index: 1, text: 'one' }],
    [{ index: 3, text: 'two' }, { index: 4, text: 'three' }],
    [{ index: 5, text: 'after' }],
  ])
  assert.equal(batches[0].contextBefore, '')
  assert.equal(batches[0].contextAfter, 'two\nthree')
  assert.equal(batches[1].contextBefore, 'before\none')
  assert.equal(batches[1].contextAfter, 'after')
  assert.equal(batches[2].contextBefore, 'two\nthree')
  assert.equal(batches[2].contextAfter, '')
})

test('buildBatches supports retrying a subset of failed indices', () => {
  const lines = ['A', 'B', 'C', 'D']
  const batches = core.buildBatches(lines, { maxLines: 2, maxChars: 1000, indices: [3, 1] })
  assert.deepEqual(batches.map(batch => batch.items.map(item => item.index)), [[1, 3]])
})

test('buildBatches respects maxChars but keeps an overlong single line intact', () => {
  const long = 'a'.repeat(1000)
  const batches = core.buildBatches([long, 'b', 'c'], { maxLines: 10, maxChars: 200 })
  assert.deepEqual(batches.map(batch => batch.items.map(item => item.index)), [[0], [1, 2]])
})

test('system prompt carries target, style, context protection and JSON rules', () => {
  const natural = core.buildSystemPrompt({ targetLanguage: 'zh-CN', style: 'natural' })
  assert.match(natural, /Galgame/)
  assert.match(natural, /成人向 HS/)
  assert.match(natural, /不要审查、删减、淡化/)
  assert.match(natural, /简体中文/)
  assert.match(natural, /JSON 数组/)
  const erotic = core.buildSystemPrompt({ targetLanguage: 'en', style: 'erotic' })
  assert.match(erotic, /官能增强/)
  assert.match(erotic, /英语/)
  const custom = core.buildSystemPrompt({ targetLanguage: 'ja', style: 'custom', customStyle: '保持敬语，用短句' })
  assert.match(custom, /保持敬语，用短句/)
})

test('user prompt embeds source lines, glossary and context as data', () => {
  const prompt = core.buildUserPrompt({
    items: [{ index: 3, text: '「先輩、だめ…」' }],
    sourceLanguage: 'ja',
    targetLanguage: 'zh-CN',
    style: 'custom',
    customStyle: '短句',
    glossary: [{ source: '先輩', target: '前辈' }],
    contextBefore: '雨の音',
    contextAfter: '彼女は顔を赤らめた',
  })
  assert.match(prompt, /"id":3/)
  assert.match(prompt, /雨の音/)
  assert.match(prompt, /前辈/)
  assert.match(prompt, /短句/)
  assert.match(prompt, /只输出 JSON 数组/)
})

test('retryPrompt includes the previous failure reason', () => {
  assert.match(core.retryPrompt('PROMPT', '缺少 1 行译文'), /缺少 1 行译文/)
  assert.match(core.retryPrompt('PROMPT', ''), /格式错误或缺少译文/)
})

test('parseModelTranslations accepts plain JSON arrays', () => {
  const result = core.parseModelTranslations('[{"id":0,"text":"你好"},{"id":1,"text":"再见"}]', [0, 1])
  assert.deepEqual(result.missing, [])
  assert.equal(result.values.get('0'), '你好')
  assert.equal(result.values.get('1'), '再见')
})

test('parseModelTranslations unwraps fences, wrappers and renamed fields', () => {
  const fenced = core.parseModelTranslations('```json\n{"translations":[{"index":1,"translation":"乙"},{"id":0,"content":"甲"}]}\n```', [0, 1])
  assert.deepEqual(fenced.missing, [])
  assert.equal(fenced.values.get('0'), '甲')
  assert.equal(fenced.values.get('1'), '乙')

  const aliases = core.parseModelTranslations('{"lines":[{"line":0,"text":"甲"},{"line":1,"text":"乙"}]}', [0, 1])
  assert.deepEqual(aliases.missing, [])
  assert.equal(aliases.values.get('1'), '乙')
})

test('parseModelTranslations tolerates prose, id-keyed objects and numbered lines', () => {
  const prose = core.parseModelTranslations('译文如下：\n[{"id":0,"text":"甲"}]\n以上。', [0])
  assert.equal(prose.values.get('0'), '甲')
  assert.deepEqual(prose.missing, [])

  const keyed = core.parseModelTranslations('{"0":"甲","1":"乙"}', [0, 1])
  assert.equal(keyed.values.get('1'), '乙')
  assert.deepEqual(keyed.missing, [])

  const numbered = core.parseModelTranslations('0: 甲\n[1] 乙\n', [0, 1])
  assert.equal(numbered.values.get('0'), '甲')
  assert.equal(numbered.values.get('1'), '乙')
  assert.deepEqual(numbered.missing, [])
})

test('parseModelTranslations reports missing and empty rows', () => {
  const result = core.parseModelTranslations('[{"id":0,"text":"甲"},{"id":1,"text":"   "}]', [0, 1, 2])
  assert.deepEqual(result.missing, [1, 2])
  assert.equal(result.values.get('0'), '甲')
  assert.deepEqual(core.parseModelTranslations('', [0]).missing, [0])
  assert.match(core.parseShortfall(result), /缺少 2 行译文/)
})

test('normalizeChatEndpoint accepts bases, full endpoints, bare hosts and localhost', () => {
  assert.equal(core.normalizeChatEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(core.normalizeChatEndpoint('https://api.deepseek.com/v1/chat/completions'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(core.normalizeChatEndpoint('api.example.com/v1/'), 'https://api.example.com/v1/chat/completions')
  assert.equal(core.normalizeChatEndpoint('localhost:11434/v1'), 'http://localhost:11434/v1/chat/completions')
  assert.equal(core.normalizeChatEndpoint('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1/chat/completions')
  assert.equal(
    core.normalizeChatEndpoint('https://generativelanguage.googleapis.com/v1beta/openai'),
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  )
})

test('normalizeChatEndpoint rejects empty, non-http and credentialed URLs', () => {
  assert.throws(() => core.normalizeChatEndpoint(''), /请填写 API 地址/)
  assert.throws(() => core.normalizeChatEndpoint('ftp://example.com/v1'), /只支持/)
  assert.throws(() => core.normalizeChatEndpoint('https://user:pass@example.com/v1'), /不能包含用户名或密码/)
})

test('parseJsonObjectInput returns objects and rejects malformed or non-object JSON', () => {
  assert.deepEqual(core.parseJsonObjectInput('', '额外请求头'), {})
  assert.deepEqual(core.parseJsonObjectInput('{"X-Test":"1"}', '额外请求头'), { 'X-Test': '1' })
  assert.throws(() => core.parseJsonObjectInput('[1,2]', '额外请求头'), /必须是 JSON 对象/)
  assert.throws(() => core.parseJsonObjectInput('{oops}', '额外请求参数'), /不是合法 JSON/)
})

test('buildChatBody fixes model/messages/stream and keeps optional provider parameters', () => {
  const body = core.buildChatBody({
    model: 'demo',
    system: 'S',
    user: 'U',
    extraBody: { temperature: 0.4, max_tokens: 2048, model: 'overridden', messages: [], stream: true },
  })
  assert.equal(body.model, 'demo')
  assert.equal(body.stream, false)
  assert.deepEqual(body.messages, [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }])
  assert.equal(body.temperature, 0.4)
  assert.equal(body.max_tokens, 2048)
})

test('extractChatContent handles string, content parts, errors and empty responses', () => {
  assert.equal(core.extractChatContent({ choices: [{ message: { content: 'OK' } }] }), 'OK')
  assert.equal(core.extractChatContent({ choices: [{ message: { content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] } }] }), 'AB')
  assert.throws(() => core.extractChatContent({ error: { message: 'bad key' } }), /bad key/)
  assert.throws(() => core.extractChatContent({ choices: [{ message: { content: '' } }] }), /空文本/)
  assert.throws(() => core.extractChatContent({}), /没有 choices/)
})
