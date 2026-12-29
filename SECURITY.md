# Security Policy

## Reporting a Vulnerability

Please do not report security vulnerabilities, exposed secrets, credentials, or private user data in public GitHub issues.

- Preferred: Use GitHub Private Vulnerability Reporting on this repository.
- Direct contact: Email `tony@zturnsgo.com` (website: https://zturnsgo.com).

If a credential or secret is accidentally exposed, revoke or rotate it immediately before scrubbing repository history and closing any secret-scanning alerts.

## Security Model & Hardening (v2.0.0)

IdeaForge is designed as a **trusted-local-machine** knowledge engine, not a public multi-tenant web server. Version 2.0.0 enforces defense-in-depth across every stage:

1. **SSRF, Redirect & Memory Protection (`engine/ingest.mjs`, `engine/run-process.mjs`)**
   - URL ingestion resolves DNS and blocks loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks (`10/8`, `172.16/12`, `192.168/16`), link-local/cloud metadata (`169.254/16`, `fe80::/10`), ULA (`fc00::/7`), CGNAT (`100.64/10`), unspecified (`0.0.0.0`, `::`), and IPv4-mapped IPv6 (`::ffff:...`).
   - Blind `curl -L` redirects are disabled; every redirect hop (maximum 5) is re-validated against DNS/IP safety checks, pinned via `--resolve`, and fetched with `--proto =http,https --proto-redir =http,https --globoff --max-filesize 5242880 --`.
   - Subprocess stdout/stderr are capped at 5 MiB by default, and child process environments are filtered through a minimal allowlist.
2. **Subprocess & Prompt Injection Isolation (`engine/engines.mjs`, `engine/generate.mjs`)**
   - `codex exec` runs with `--ignore-user-config --ignore-rules --no-read-memories --no-subagents --web-search disabled` inside an isolated empty scratch directory (`-C`).
   - `claude -p` disables built-in and MCP tools (`--tools "" --disallowedTools mcp__* --strict-mcp-config`).
   - Untrusted source text is wrapped in `<UNTRUSTED_SOURCE_DATA>` boundaries; absolute host paths are never embedded in LLM prompts or `pages.json` `source` fields for generated pages.
3. **Deterministic HTML Gate, Offline CSP & Sandbox (`engine/generate.mjs`, `engine/forge.mjs`)**
   - `validateHtml()` rejects external `http(s)://` / protocol-relative `<script src>`, `<link href>`, `<img src>`, `<iframe>`, `<object>`, `<embed>`, `javascript:` URIs, and inline `fetch()`/`XMLHttpRequest`/`navigator.sendBeacon` calls, and injects an offline `<meta http-equiv="Content-Security-Policy">` into `<head>`.
   - `forge serve` serves the Dashboard with strict `default-src 'self'; script-src 'self'; style-src 'self'` (zero inline scripts or `innerHTML`) and serves generated/imported pages with `sandbox allow-scripts;` + `connect-src 'none'` + `Referrer-Policy: no-referrer`.
   - These HTTP headers apply when viewing via `forge serve`; opening raw HTML via `file://` relies on the embedded offline `<meta>` CSP.
4. **Content Moderation & Endpoint Locking (`engine/moderation.mjs`, `engine/ingest.mjs`, `engine/forge.mjs`)**
   - Deterministic fail-closed NSFW/harmful content moderation runs on both input and output, with a pluggable server moderation hook for hosted deployments.
   - `OLLAMA_HOST` is locked to loopback (`127.0.0.1`, `localhost`, `::1`) by default; non-loopback endpoints require `IDEAFORGE_ALLOW_REMOTE_OLLAMA=1` plus `https://`.
   - HTTP `POST /generate` strictly rejects unknown/BYOK override fields and restricts image inputs to the project workspace boundary.
