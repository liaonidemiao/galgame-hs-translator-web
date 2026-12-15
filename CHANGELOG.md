# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2026-12-15

### Added

- Static single-page Galgame / visual-novel translation workbench.
- Nine provider presets and arbitrary OpenAI-compatible endpoints.
- Worker pool with 1–16 concurrent requests, configurable batch size and retries.
- Line-aligned output with blank-line preservation.
- Glossary parsing (`=`, `=>`, `→`, tab, key/value objects and arrays).
- Style presets: natural, faithful, erotic enhancement, and custom.
- Strict and tolerant translation JSON parsing.
- One-click retry for failed lines and cancellation that keeps completed output.
- TXT/Markdown/JSON/JSONL import and TXT/JSONL export.
- Optional same-origin local proxy server with origin checks, metadata-target blocking and bounded request/response sizes.
- Direct `file://` mode for APIs that send CORS headers.
- Browser-local settings and opt-in API key persistence.
- Dark/light/auto themes and responsive layout.
- Dockerfile, Compose file, CI workflow and GitHub Pages deployment workflow.
- Node built-in unit and server tests.
- Chinese and English documentation with preview screenshot and demo fixture instructions.
