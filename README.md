# IdeaForge

Turn a text idea, webpage link, or image into a self-contained HTML knowledge page. IdeaForge archives the source and keeps generated pages in a hardened, local-first dashboard with zero runtime npm dependencies. Model and URL processing may use external providers when configured.

把想法、网页链接或图片整理成自包含单文件 HTML。原始素材与成果保存在本机，零运行时第三方依赖。选择云端模型或网页采集服务时，相关输入可能发往对应供应商。

## Start without a model

Use Node.js 20 or later (`.nvmrc` pins Node 22; [CI](.github/workflows/test.yml) tests Node 20, 22, and 24). There are no npm packages to install. From a fresh clone:

```sh
git clone https://github.com/shengdabai/IdeaForge.git
cd IdeaForge
node engine/forge.mjs --self-test
node engine/forge.mjs --ingest-only "What makes a useful reading note?"
node engine/forge.mjs serve
```

The text-only ingest archives the sample under `inputs/`. It does not use your profile, contact a model, or create a dashboard card. To see a card without a model, [import an existing HTML file](#import-an-existing-html-file).

`serve` listens only on `127.0.0.1`, on port 8765 by default. If the port is busy, use `node engine/forge.mjs serve --port=8766`. Open the exact URL printed in the terminal and use Ctrl+C to stop the server. Do not share that URL. Its `#forge-token=...` fragment is removed from the address bar and kept only in memory. The dashboard sends it as the `X-Forge-Token` header for `POST /generate` and `POST /generate/:id/cancel`. Reopen the printed URL after a refresh if generation needs the token again. The token gates generation and cancellation, not all local reads. IdeaForge is designed for a trusted local machine, not as a public or shared web service.

On macOS, double-click [start-dashboard.command](start-dashboard.command) to open the browser and see the exact Dashboard URL in its terminal. CLI generation also opens the resulting HTML on macOS. On other platforms, open the printed file yourself.

## Generate a page

Copy the public [profile template](profile.md) to the git-ignored local file, then replace its prompts with only the context you want the selected engine to receive.

```sh
if [ ! -e profile.local.md ] && [ ! -L profile.local.md ]; then
  cp profile.md profile.local.md
fi
```

This is a first-run step. Do not overwrite an existing profile. A missing, too short, or unfinished profile stops generation before the input is archived or a model called. Once ready, run one of these examples or use the dashboard form:

```sh
node engine/forge.mjs "What makes a useful reading note?"
node engine/forge.mjs --engine=claude "What makes a useful reading note?"
node engine/forge.mjs --engine=ollama "What makes a useful reading note?"
```

- **Codex (default) or Claude** uses the corresponding CLI and its configured service and account. `codex exec` runs in an isolated empty scratch directory with user configs, rules, memories, subagents, and web search disabled; `claude -p` disables built-in and MCP tools. Model usage may be billed. A git-ignored file is not a guarantee that its contents stay on-device.
- **Ollama** needs the CLI and a compatible locally installed model. Choose it with `IDEAFORGE_OLLAMA_MODEL`. `OLLAMA_HOST` is locked to loopback (`127.0.0.1`, `localhost`, `::1`) by default; non-loopback endpoints require `IDEAFORGE_ALLOW_REMOTE_OLLAMA=1` and `https://`.
- **URL inputs** are validated against DNS/IP SSRF guards (blocking loopback, RFC1918, link-local/metadata, ULA, CGNAT, and IPv4-mapped IPv6) with manual per-hop redirect validation (max 5 hops). Set `FIRECRAWL_API_KEY` to enable Firecrawl v2 scraping (required for `mp.weixin.qq.com` links).
- **Image inputs** enforce a 15 MiB size cap, separate `.svg` safety checks from raster bitmaps, restrict HTTP `/generate` image paths to the project workspace, and attempt image description through loopback Ollama (`IDEAFORGE_VISION_MODEL`).
- Generated pages pass deterministic input/output moderation (`engine/moderation.mjs`) and HTML offline-security validation (`validateHtml`), receive an embedded offline `<meta http-equiv="Content-Security-Policy">`, and can be exported as sanitized standalone HTML from the dashboard.

## Import an existing HTML file

```text
node engine/forge.mjs import <file-or-directory> [--category=name] [--copy|--link] [--exclude=glob,glob]
```

- default (or `--copy`): copies HTML into `pages/<category>/` so the HTTP dashboard can open it. Originals remain untouched.
- `--link` registers an existing path without copying it. The resulting `file://` links are for local-file workflows. They do not open from the HTTP dashboard (the dashboard marks them with a local-only badge).
- Import skips already registered paths, common browser-extension fragments, and HTML files smaller than 300 bytes. It does not copy relative stylesheets or images. Review imported HTML before opening or sharing it.

## Project map and verification

| Path or command | Purpose |
| --- | --- |
| [engine/forge.mjs](engine/forge.mjs) | CLI, atomic indexing, import, and local HTTP server (`/api/health`, `/generate`, `/generate/:id/cancel`) |
| [engine/ingest.mjs](engine/ingest.mjs), [engine/generate.mjs](engine/generate.mjs), [engine/engines.mjs](engine/engines.mjs) | SSRF-hardened intake, prompt boundary + HTML security gate, and isolated model adapters |
| [engine/moderation.mjs](engine/moderation.mjs), [engine/providers.mjs](engine/providers.mjs), [engine/run-process.mjs](engine/run-process.mjs) | Deterministic fail-closed moderation, Open-Core provider registry, and bounded subprocess runner |
| [index.html](index.html), [dashboard.css](dashboard.css), [dashboard.js](dashboard.js), [theme-init.js](theme-init.js), [templates/golden.html](templates/golden.html) | Strict-CSP, zero-`innerHTML` dashboard and responsive golden output layout |
| [SPEC.md](SPEC.md) | System design specification (`v2.0.0`) |
| [SECURITY.md](SECURITY.md) | Security model and private vulnerability reporting (`tony@zturnsgo.com`) |
| [llms.txt](llms.txt) | Machine-readable repository overview for AI tools |
| `npm run test` | `node engine/forge.mjs --self-test && node --test engine/*.test.mjs` (CLI self-test, then local regression and security test suites) |

Maintained by [Tony Sheng](https://zturnsgo.com) (`tony@zturnsgo.com`). Released under the [MIT License](LICENSE).
