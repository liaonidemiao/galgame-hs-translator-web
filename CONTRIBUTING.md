# Contributing

Thanks for helping improve Galgame HS Translator.

## Development setup

There is no build step and no third-party runtime dependency.

```bash
git clone <your-fork>
cd galgame-hs-translator-web
npm run check
npm test
npm start
```

Requires Node.js 20 or newer.

## Code guidelines

- **Frontend**: native HTML, CSS, and classic JavaScript. Keep `index.html` + `src/core.js` + `src/app.js` + `src/styles.css` deployable without a bundler.
- **Shared logic** belongs in `src/core.js`; it must not depend on the DOM or Node built-ins.
- **Browser-only logic** belongs in `src/app.js`.
- **Server logic** belongs in `server.mjs`. It must remain dependency-free and bind to loopback by default.
- Avoid `innerHTML` for user-controlled strings. Use `textContent` and DOM creation.
- Keep API keys out of URLs, logs, committed files, and test fixtures.
- Add or update tests for behavior changes in parsing, batching, endpoint handling, or proxy security.
- Keep prompts explicit about preserving source line count and JSON output.

## Before opening a PR

```bash
npm run check
npm test
```

If you changed UI behavior, test in a real browser (light and dark themes, narrow viewport, `file://`, and `npm start`). Include a short description of the change and, for UI changes, a screenshot.

## Commit style

Small, focused commits are preferred. Examples:

- `feat: add glossary import`
- `fix: preserve blank lines on JSONL export`
- `docs: clarify proxy deployment`

No commit or PR should include real API keys, private game text, or copyrighted game assets.

## Adding a provider preset

Update `PROVIDERS` in `src/core.js`. Provide:

- a stable `id`;
- a display `name`;
- an example `endpoint`;
- a default `model`;
- optional example `models`;
- `keyOptional` for local servers.

All presets must speak the OpenAI Chat Completions protocol. Providers that need other parameters can use the existing advanced JSON fields rather than adding provider-specific UI.

## Adding a style

Add the instruction to `STYLE_PRESETS` and a label to `STYLE_OPTIONS` in `src/core.js`. Keep the final output contract unchanged: one JSON object per input line, keyed by the original line id.
