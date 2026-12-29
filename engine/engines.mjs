import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ollamaBaseUrl } from "./ingest.mjs";
import { runProcess } from "./run-process.mjs";

const DEFAULT_ENGINE = "codex";
const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 900;
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const ENGINE_ENV = { NO_COLOR: "1", TERM: "dumb" };

const ENGINE_ALLOWED_ENV = {
  codex: ["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID"],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR"],
  ollama: ["OLLAMA_MODELS", "OLLAMA_ORIGINS"],
};

function sleep(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error("Engine run aborted."), { name: "AbortError", aborted: true }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("Engine run aborted."), { name: "AbortError", aborted: true }));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeEngineName(engineName) {
  const name = (engineName || DEFAULT_ENGINE).trim().toLowerCase();
  if (!["codex", "claude", "ollama"].includes(name)) {
    throw new Error(`Unknown engine "${engineName}". Expected one of: codex, claude, ollama.`);
  }
  return name;
}

/**
 * Build the CLI invocation for an engine. The prompt is always delivered on
 * stdin: it embeds the golden template plus the ingested article, so it can
 * exceed the kernel argv limits (1 MiB total on macOS, 128 KiB per argument on
 * Linux) when passed as a command-line argument.
 */
export function engineInvocation(
  engineName,
  prompt,
  { outputFile = "", scratchDir = "", legacyCodexFlags = false } = {},
) {
  switch (normalizeEngineName(engineName)) {
    case "codex": {
      const workdir = scratchDir || path.join(tmpdir(), "ideaforge-codex-scratch");
      const isolationArgs = legacyCodexFlags
        ? []
        : [
          "--ignore-user-config",
          "--ignore-rules",
          "--no-read-memories",
          "--no-subagents",
          "--web-search",
          "disabled",
        ];
      return {
        command: "codex",
        args: [
          "exec",
          "--skip-git-repo-check",
          "--ephemeral",
          "--sandbox",
          "read-only",
          "--color",
          "never",
          ...isolationArgs,
          "-C",
          workdir,
          ...(outputFile ? ["--output-last-message", outputFile] : []),
          "-",
        ],
        input: prompt,
        cwd: workdir,
        allowedEnvKeys: ENGINE_ALLOWED_ENV.codex,
      };
    }
    case "claude":
      // Generation needs only the supplied prompt. Source articles must not be
      // able to invoke local commands, read files, or use configured MCP tools.
      return {
        command: "claude",
        args: [
          "-p",
          "--output-format",
          "text",
          "--no-session-persistence",
          "--tools",
          "",
          "--disallowedTools",
          "mcp__*",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
        ],
        input: prompt,
        allowedEnvKeys: ENGINE_ALLOWED_ENV.claude,
      };
    case "ollama": {
      const model = process.env.IDEAFORGE_OLLAMA_MODEL || process.env.OLLAMA_MODEL || "qwen3-coder:30b";
      return {
        command: "ollama",
        args: ["run", model, "--hidethinking"],
        input: prompt,
        model,
        allowedEnvKeys: ENGINE_ALLOWED_ENV.ollama,
      };
    }
    default:
      throw new Error(`Unsupported engine: ${engineName}`);
  }
}

function runEngineProcess(invocation, { signal, extraEnv = {}, execProcess = runProcess } = {}) {
  return execProcess(invocation.command, invocation.args, {
    input: invocation.input,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    env: { ...ENGINE_ENV, ...extraEnv },
    allowedEnvKeys: invocation.allowedEnvKeys || [],
    cwd: invocation.cwd,
    signal,
    stripAnsiOutput: true,
  });
}

function isUnsupportedCodexFlagError(error) {
  const text = `${error?.message || ""}\n${error?.stderr || ""}`;
  return /(?:unexpected argument|unknown option|unrecognized option|flag provided but not defined)/i.test(text);
}

async function runCodex(prompt, { signal, execProcess = runProcess } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "ideaforge-codex-"));
  const scratchDir = path.join(dir, "scratch");
  await mkdir(scratchDir, { recursive: true });
  const outputFile = path.join(dir, "last-message.txt");
  try {
    let result;
    try {
      result = await runEngineProcess(
        engineInvocation("codex", prompt, { outputFile, scratchDir }),
        { signal, execProcess },
      );
    } catch (error) {
      if (error?.aborted || error?.spawnFailed || !isUnsupportedCodexFlagError(error)) {
        throw error;
      }
      console.warn("[IdeaForge] codex CLI rejected newer isolation flags; falling back to legacy sandbox flags.");
      result = await runEngineProcess(
        engineInvocation("codex", prompt, { outputFile, scratchDir, legacyCodexFlags: true }),
        { signal, execProcess },
      );
    }
    try {
      const finalMessage = (await readFile(outputFile, "utf8")).trim();
      if (finalMessage) return finalMessage;
    } catch {
      // Fall back to stdout below. Codex versions before --output-last-message may not write the file.
    }
    if (!result.stdout) {
      throw new Error("codex returned no stdout and no final-message file.");
    }
    return result.stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runClaude(prompt, { signal, execProcess = runProcess } = {}) {
  console.error(
    "[IdeaForge] Note: claude -p may use independent Claude Code/API billing. Default engine remains codex.",
  );
  const result = await runEngineProcess(engineInvocation("claude", prompt), { signal, execProcess });
  if (!result.stdout) throw new Error("claude returned empty output.");
  return result.stdout;
}

async function runOllama(prompt, { signal, execProcess = runProcess } = {}) {
  // Enforce loopback-only OLLAMA_HOST lock (or explicit opt-in https:// remote).
  const validatedHost = ollamaBaseUrl();
  const invocation = engineInvocation("ollama", prompt);
  const result = await runEngineProcess(invocation, {
    signal,
    extraEnv: { OLLAMA_HOST: validatedHost },
    execProcess,
  });
  if (!result.stdout) throw new Error(`ollama model "${invocation.model}" returned empty output.`);
  return result.stdout;
}

async function runOnce(engineName, prompt, options = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error("Prompt is empty.");
  switch (normalizeEngineName(engineName)) {
    case "codex":
      return runCodex(prompt, options);
    case "claude":
      return runClaude(prompt, options);
    case "ollama":
      return runOllama(prompt, options);
    default:
      throw new Error(`Unsupported engine: ${engineName}`);
  }
}

export async function run(
  engineName = DEFAULT_ENGINE,
  prompt,
  { attempt: runAttempt = runOnce, maxAttempts = MAX_ATTEMPTS, baseDelayMs = BASE_DELAY_MS, signal } = {},
) {
  const engine = normalizeEngineName(engineName);
  const errors = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw Object.assign(new Error(`Engine "${engine}" aborted.`), { name: "AbortError", aborted: true });
    }
    try {
      const output = await runAttempt(engine, prompt, { signal });
      const text = String(output || "").trim();
      if (!text) throw new Error(`${engine} returned empty output.`);
      return text;
    } catch (error) {
      if (error?.aborted || signal?.aborted) throw error;
      errors.push(`attempt ${attempt}: ${error.message}`);
      // A CLI that cannot even start (not installed, not on PATH) will not
      // appear on the next attempt; retrying only delays the real message.
      if (error?.spawnFailed) {
        throw new Error(`Engine "${engine}" could not be started. Is the "${engine}" CLI installed and on PATH?\n${errors.join("\n")}`);
      }
      if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1), signal);
    }
  }
  throw new Error(`Engine "${engine}" failed after ${maxAttempts} attempts:\n${errors.join("\n")}`);
}

export const __test__ = {
  normalizeEngineName,
  isUnsupportedCodexFlagError,
  runCodex,
};
