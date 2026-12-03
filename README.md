# IdeaForge

Turn a text idea, webpage link, or image into a single HTML knowledge page. IdeaForge archives the source and keeps the generated pages in a local dashboard. Model and URL processing may use external providers.

把想法、网页链接或图片整理成单文件 HTML。原始素材和成果保存在本机。选择云端模型或网页采集服务时，相关输入可能发往供应商。

## Start without a model

Use Node.js 18 or later. [CI](.github/workflows/test.yml) uses Node.js 22. There are no npm packages to install. From a fresh clone:

```sh
git clone https://github.com/shengdabai/IdeaForge.git
cd IdeaForge
node engine/forge.mjs --self-test
node engine/forge.mjs --ingest-only "What makes a useful reading note?"
node engine/forge.mjs serve
```

The text-only ingest archives the sample under `inputs/`. It does not use your profile, contact a model, or create a dashboard card. To see a card without a model, [import an existing HTML file](#import-an-existing-html-file).

`serve` listens only on `127.0.0.1`, on port 8765 by default. If the port is busy, use `node engine/forge.mjs serve --port=8766`. Open the exact URL printed in the terminal and use Ctrl+C to stop the server. Do not share that URL. Its `#forge-token=...` fragment is removed from the address bar and kept only in memory. The dashboard sends it as the `X-Forge-Token` header for `POST /generate`. Reopen the printed URL after a refresh if generation needs the token again. The token gates generation, not all local reads. IdeaForge is designed for a trusted local machine, not as a public or shared web service.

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

- **Codex (default) or Claude** uses the corresponding CLI and its configured service and account. The prompt includes the local profile and ingested content. Model usage may be billed. A git-ignored file is not a guarantee that its contents stay on-device.
- **Ollama** needs the CLI and a compatible locally installed model. Choose it with `IDEAFORGE_OLLAMA_MODEL`. Ollama generation and image reading can use a remote endpoint if `OLLAMA_HOST` points to one.
- **URL inputs** may contact the website or send the link to Firecrawl. WeChat links require Firecrawl. **Image inputs** copy the original into `inputs/` and attempt image description through Ollama, independently of the generation engine. Use `IDEAFORGE_VISION_MODEL` to choose that model.
- Generated pages go into `pages/`, with an entry in `pages.json`. Review them before sharing. Embedded provenance can point back to archived material or source URLs.

## Import an existing HTML file

```text
node engine/forge.mjs import <file-or-directory> [--category=name] [--copy|--link] [--exclude=glob,glob]
```

- default (or `--copy`): copies HTML into `pages/<category>/` so the HTTP dashboard can open it. Originals remain untouched.
- `--link` registers an existing path without copying it. The resulting `file://` links are for local-file workflows. They do not open from the HTTP dashboard.
- Import skips already registered paths, common browser-extension fragments, and HTML files smaller than 300 bytes. It does not copy relative stylesheets or images. Review imported HTML before opening or sharing it.

## Project map and verification

| Path or command | Purpose |
| --- | --- |
| [engine/forge.mjs](engine/forge.mjs) | CLI, indexing, import and local server |
| [engine/ingest.mjs](engine/ingest.mjs), [engine/generate.mjs](engine/generate.mjs), [engine/engines.mjs](engine/engines.mjs) | Source intake, prompt assembly and model adapters |
| [index.html](index.html), [templates/golden.html](templates/golden.html) | Dashboard and example output layout |
| [SPEC.md](SPEC.md) | Design intent. Use this README and the implementation for current operating commands. |
| [SECURITY.md](SECURITY.md) | Private reporting instructions |
| `npm run test` | `node engine/forge.mjs --self-test && node --test engine/*.test.mjs` (CLI self-test, then local regression fixtures) |

Maintained by [Tony Sheng](https://github.com/shengdabai). Released under the [MIT License](LICENSE).
