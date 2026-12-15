# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.x | Yes |

## Reporting a vulnerability

Please report security issues privately through the repository's **Security → Report a vulnerability** form when available, or open a minimal issue asking for a private contact channel. Do not include real API keys, private game scripts, personal data, or exploit details in a public issue.

Useful reports include:

- the affected browser and version;
- whether the page was opened via `file://`, `npm start`, Docker, or a static host;
- reproduction steps that do not contain real credentials;
- the expected and actual result.

## API keys

- API keys are stored in the browser. The key is written to `localStorage` only when “remember key on this browser” is enabled; otherwise it is held in `sessionStorage`.
- The local server does not persist API keys and does not write request bodies or authorization headers to logs.
- The page sends the key only to the configured model endpoint (direct mode) or to the same-origin `/api/proxy` endpoint (proxy mode).
- Never commit a real key to the repository, an issue, a screenshot, or a fixture.

If a key is exposed, revoke it with the provider immediately and create a replacement.

## Local proxy

- The default bind address is `127.0.0.1`, so only the local machine can connect.
- `/api/proxy` accepts same-origin browser requests. Requests carrying a foreign `Origin` are rejected.
- The proxy rejects `file://`, credentialed URLs, non-HTTP(S) targets, link-local `169.254.0.0/16` targets, and common cloud metadata hostnames.
- Hop-by-hop headers, `Host`, `Origin`, `Referer`, `Cookie`, and `Accept-Encoding` are not forwarded.
- Upstream status and body are passed through; upstream `set-cookie` headers are not.
- If you bind the server to a wider interface or publish it through a tunnel/reverse proxy, add authentication and transport security at that layer.

## Static hosting

GitHub Pages and other static hosts only serve the HTML/CSS/JS files. There is no server-side secret or state in that deployment. Requests go directly from the browser to the model provider.
