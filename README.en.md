# Galgame HS Translator

**A static, zero-build web workbench for translating Galgame / visual-novel text with any OpenAI-compatible model API.**

Line-aligned output, concurrent requests, glossary support, style presets, retries, and static deployment. Bring your own endpoint, model, and API key.

English · [简体中文](README.md)

![MIT License](https://img.shields.io/badge/license-MIT-5b5bf5)
![Vanilla JavaScript](https://img.shields.io/badge/frontend-vanilla%20JS-e65ba7)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-18845b)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)

![Galgame HS Translator workbench](docs/preview.png)

> The preview uses demo data. The API key shown in the screenshot is a placeholder.

## Features

- **Open `index.html` directly** or run the zero-dependency local server with `npm start`.
- **OpenAI-compatible providers**: DeepSeek, OpenAI, OpenRouter, Gemini's OpenAI-compatible endpoint, SiliconFlow, Groq, Ollama, LM Studio, or any custom endpoint.
- **Concurrent worker pool**: 1–16 workers, batching by line count and character budget, live progress.
- **Line alignment**: blank lines are preserved and skipped; `translations[i]` always belongs to source line `i`.
- **Glossary**: one `source=target` pair per line, injected into every request.
- **Style presets**: natural visual-novel dialogue, faithful literal translation, erotic enhancement, or a custom instruction.
- **Explicit-scene support**: the default prompt asks the model to preserve the source's explicitness, tone, onomatopoeia, and bodily details without censoring or softening it.
- **Context**: up to 3 neighboring lines before and after each batch are supplied as context only.
- **Tolerant parsing**: plain JSON arrays, fenced JSON, wrapper objects, renamed fields, numbered lists, and id-keyed objects are accepted.
- **Resilience**: retries, single-line fallback for missing rows, one-click retry for failed lines, cancellation that keeps completed output, and 429-aware behavior.
- **TXT / JSON / JSONL import**, plus TXT / JSONL export.
- **Optional local proxy** for APIs without CORS headers. Same-origin requests only; keys are never stored by the server.
- **Browser-local settings**. The API key is persisted only when the user opts in to “remember on this browser”; otherwise it lives in `sessionStorage`.
- **No runtime dependencies, no build step**.

## Quick start

Browser requirement: a current Chrome, Edge, Firefox, or Safari with `fetch` and `AbortController` support. Node.js 20+ is only required for the optional local server and tests.

### 1. Open the HTML file

Open `index.html` in a browser. This uses direct browser requests, so the target API must send CORS headers. If the connection test reports a network/CORS error, use the local server below.

### 2. Run the local server (recommended)

Requires Node.js 20 or newer. There are no npm dependencies, so `npm install` is usually unnecessary.

```bash
npm start
```

Open `http://127.0.0.1:8787`.

```bash
npm start -- --port 8788
npm start -- --host 0.0.0.0 --port 8787
```

The server exposes:

- `/` — static workbench
- `/api/proxy` — same-origin forwarding to the configured model API
- `/healthz` — health check

To use forwarding, open **Advanced API options → Request mode** and select **Local proxy**; keep the proxy URL as `/api/proxy`.

### 3. Docker

```bash
docker compose up -d --build
```

Then open `http://127.0.0.1:8787`. The compose file binds the published port to loopback only.

## Usage

1. Choose a provider preset or enter a custom API base URL.
2. Enter a model ID and API key, then click **Test connection**.
3. Pick source/target languages and a style. Optionally edit the glossary and custom style.
4. Paste text (one segment per line), load a file, or drop a file onto the source editor.
5. Adjust **Concurrency**, **Lines per batch**, and **Retries**.
6. Click **Start translation**. Batches appear in the output as they finish.
7. Copy or download the result. If some lines failed, click **Retry failed lines**.

### Concurrency

“Concurrency” means the number of simultaneous API requests, not CPU threads. The browser uses a worker pool with `fetch`; results are written by original line index, so order never changes.

Recommended ranges:

- Cloud APIs: 2–6 concurrent workers, 10–20 lines per batch.
- Local models: 1–2 concurrent workers, depending on VRAM and server capacity.
- Respect your provider's rate limits.

### Glossary format

```text
雪乃=雪乃
先輩=前辈
お兄ちゃん=哥哥
```

Also accepted: `=>`, `→`, and tabs as separators. Lines starting with `#` are ignored. Up to 500 unique entries are used.

### Output format

TXT keeps the original line layout, including blank lines. JSONL export contains:

```json
{"index":0,"source":"原文","translation":"译文"}
```

Imported `.json` / `.jsonl` may contain strings or objects with a `text`, `source`, `ja`, `orig`, `original`, or `content` field.

## Provider examples

Presets are starting points. Check your provider for the actual current endpoint and model IDs.

| Provider | API base | Example model |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.0-flash` |
| SiliconFlow | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` |
| Ollama | `http://localhost:11434/v1` | a model you have pulled |
| LM Studio | `http://localhost:1234/v1` | a model you have loaded |

The app sends:

```http
POST {base}/chat/completions
Authorization: Bearer {apiKey}
Content-Type: application/json
```

with `model`, a `system` message, a `user` message, and `stream: false`. The response must expose `choices[0].message.content` as a string or as an array of text parts.

Extra headers and extra body fields can be configured as JSON under **Advanced API options**. Extra body fields cannot override `model`, `messages`, or `stream`.

## Direct mode vs local proxy

| Mode | How | API requirement | Good for |
| --- | --- | --- | --- |
| Direct | Open the HTML file or local server page | API must allow the page origin via CORS | CORS-enabled APIs, Ollama, LM Studio, self-hosted services |
| Local proxy | Run `npm start`, then choose Local proxy | No CORS requirement | Cloud APIs without browser CORS headers |

The proxy listens on loopback by default, stores no API key, and logs no request bodies. Browser requests from another origin are rejected. Link-local/metadata targets are blocked. If you change the bind address to expose the server to a network, put authentication in front of it.

## Privacy and security

- No analytics, telemetry, or author-operated backend.
- Text goes only to the model API you configure.
- An API key is saved in `localStorage` only after enabling “remember key”; without it, the key stays in `sessionStorage` and is cleared when the tab closes.
- The local proxy does not persist keys or request bodies.
- Never commit a real API key. Do not use “remember key” on shared computers.
- The frontend contains no content filter, but model output still depends on the selected provider's own policies.

## Deploy to GitHub Pages

This repository includes `.github/workflows/pages.yml`.

1. Push the project to GitHub.
2. Open **Settings → Pages** and set **Source** to **GitHub Actions**.
3. Push to `main`, or run **Deploy to GitHub Pages** manually.
4. Open `https://<username>.github.io/<repo>/`.

All assets use relative paths, so subpath deployments work. GitHub Pages is static-only and therefore supports direct browser requests; APIs without CORS need a separate HTTPS relay or local `npm start`.

## Deploy to Nginx / any static host

Copy these files to the site root:

```text
index.html
favicon.svg
src/
```

No Node process is required for static hosting. Run `node server.mjs` (or Docker) only if you want `/api/proxy`.

## Development and tests

```bash
npm run check   # syntax checks
npm test        # 23 core and server tests
npm start       # local server
```

Tests use the built-in Node test runner. There are no third-party dependencies.

```text
galgame-hs-translator-web/
├─ index.html
├─ favicon.svg
├─ src/
│  ├─ core.js       # shared prompts, batching, parsing, endpoint helpers
│  ├─ app.js        # browser state, worker pool, API calls, UI
│  └─ styles.css
├─ server.mjs       # static server + local proxy
├─ tests/
├─ docs/preview.png
├─ Dockerfile
├─ docker-compose.yml
└─ .github/workflows/
```

### How a translation runs

```text
input text
  → split source lines / build batches with original indices
  → N concurrent workers claim batches
  → build system + user messages with context, glossary, style
  → POST {endpoint}/chat/completions
  → parse JSON or tolerant id → text output
  → retry / single-line fallback for missing rows
  → merge into the original line array
  → copy or export TXT / JSONL
```

Adding a provider usually only means updating `PROVIDERS` in `src/core.js`. Adding a style means extending `STYLE_PRESETS` and `STYLE_OPTIONS`.

## FAQ

**Connection test fails with CORS or “Failed to fetch”.**

Run `npm start`, open `http://127.0.0.1:8787`, and choose **Local proxy** under advanced options.

**HTTP 401 or 403.**

Check the API key, provider, model availability, and account balance. Confirm the same endpoint/model/key with `curl` first.

**The model returns empty text.**

Some reasoning models only return `reasoning_content`. Use a chat/translation model.

**Some lines are refused by the provider.**

The app retries missing rows and falls back to single-line requests. If a provider still refuses, switch model/provider or adjust your custom style. Provider-side policies are outside the app's control.

**Is there a total line limit?**

There is no fixed total line limit. Requests are split by 1–40 lines and an 8000-character batch budget; one overlong line gets its own batch.

**Why is the API key in the screenshot fake?**

The preview uses demo data. Use your own key and never commit it.

## Roadmap

- [ ] CSV/JSON glossary import
- [ ] Translation memory / local cache
- [ ] Character-specific names and speech styles
- [ ] XLSX and game-script format adapters
- [ ] Optional streaming display
- [ ] More provider presets and automatic model discovery

Issues and PRs are welcome.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Before opening a PR:

```bash
npm run check
npm test
```

Never include real API keys, private game scripts, or personal data in issues, screenshots, tests, or commits.

## License

[MIT](LICENSE)

“HS” refers to adult scenes in visual novels. This project only provides a translation workflow and ships no game assets or copyrighted game text.
