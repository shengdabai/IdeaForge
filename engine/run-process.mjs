import { spawn } from "node:child_process";

const KILL_GRACE_MS = 5_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 5 * 1024 * 1024; // 5 MiB

// Minimal safe environment allowlist: never leak arbitrary parent process
// secrets (cloud keys, tokens, API credentials) to child subprocesses.
export const BASE_SAFE_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "NO_COLOR",
  "COLORTERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

const activeChildren = new Set();

function stripAnsi(text) {
  return String(text || "").replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

export function buildSafeEnv(overrides = {}, allowedEnvKeys = []) {
  const safe = {};
  const allow = new Set([...BASE_SAFE_ENV_KEYS, ...allowedEnvKeys]);
  for (const key of allow) {
    if (process.env[key] !== undefined) {
      safe[key] = process.env[key];
    }
  }
  if (overrides && typeof overrides === "object") {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete safe[key];
      else safe[key] = String(value);
    }
  }
  return safe;
}

export function killActiveProcesses() {
  for (const child of activeChildren) {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Process already exited.
          }
        }, 1_000);
        timer.unref?.();
      }
    } catch {
      // Ignore already exited processes.
    }
  }
}

function createAbortError(command) {
  return Object.assign(new Error(`${command} was aborted.`), {
    name: "AbortError",
    code: "ABORT_ERR",
    aborted: true,
  });
}

/**
 * Run a child process to completion and collect its output.
 *
 * - stdout/stderr are collected as Buffers and decoded once at the end, so a
 *   multi-byte UTF-8 character split across two pipe chunks is never corrupted.
 * - stdout and stderr are bounded by hard byte caps (default 5 MiB each) to
 *   prevent memory exhaustion.
 * - Child environment is filtered through an explicit allowlist so parent
 *   secrets are never leaked into subprocesses.
 * - `input` is written to stdin; an EPIPE from a child that exits before
 *   reading it is swallowed (the exit code carries the real failure).
 * - On timeout or AbortSignal cancellation, the child receives SIGTERM, then
 *   SIGKILL after a grace period.
 * - Exit by signal is reported by name instead of "code null".
 */
export function runProcess(
  command,
  args,
  {
    input,
    timeoutMs,
    env,
    allowedEnvKeys = [],
    cwd,
    signal,
    stripAnsiOutput = false,
    maxStdoutBytes = DEFAULT_MAX_OUTPUT_BYTES,
    maxStderrBytes = DEFAULT_MAX_OUTPUT_BYTES,
  } = {},
) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(command));
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: buildSafeEnv(env, allowedEnvKeys),
        ...(cwd ? { cwd } : {}),
      });
    } catch (error) {
      reject(Object.assign(new Error(`Failed to start ${command}: ${error.message}`), { code: error.code, spawnFailed: true }));
      return;
    }

    activeChildren.add(child);
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let done = false;
    let killTimer = null;

    const terminateChild = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // Already gone.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Already gone.
          }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const finish = (callback) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      callback();
    };

    const onAbort = () => {
      if (done) return;
      terminateChild();
      finish(() => reject(createAbortError(command)));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = timeoutMs
      ? setTimeout(() => {
        if (done) return;
        terminateChild();
        finish(() => reject(new Error(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`)));
      }, timeoutMs)
      : null;

    child.stdout.on("data", (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (Number.isFinite(maxStdoutBytes) && stdoutBytes > maxStdoutBytes) {
        terminateChild();
        finish(() => reject(Object.assign(
          new Error(`${command} exceeded maximum stdout size (${maxStdoutBytes} bytes)`),
          { code: "OUTPUT_LIMIT_EXCEEDED" },
        )));
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr.on("data", (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buf.length;
      if (Number.isFinite(maxStderrBytes) && stderrBytes > maxStderrBytes) {
        terminateChild();
        finish(() => reject(Object.assign(
          new Error(`${command} exceeded maximum stderr size (${maxStderrBytes} bytes)`),
          { code: "OUTPUT_LIMIT_EXCEEDED" },
        )));
        return;
      }
      stderrChunks.push(buf);
    });

    child.stdin.on("error", () => {
      // The child closed stdin early (EPIPE). Its exit status reports the cause.
    });
    child.on("error", (error) => {
      activeChildren.delete(child);
      clearTimeout(killTimer);
      finish(() => reject(Object.assign(new Error(`Failed to start ${command}: ${error.message}`), { code: error.code, spawnFailed: true })));
    });
    child.on("close", (code, signalName) => {
      activeChildren.delete(child);
      clearTimeout(killTimer);
      finish(() => {
        const decode = (chunks) => {
          const text = Buffer.concat(chunks).toString("utf8");
          return stripAnsiOutput ? stripAnsi(text).trim() : text;
        };
        const stdout = decode(stdoutChunks);
        const stderr = decode(stderrChunks);
        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }
        const reason = code === null ? `was terminated by ${signalName || "a signal"}` : `exited with code ${code}`;
        const detail = stderr.trim();
        reject(Object.assign(new Error(`${command} ${reason}${detail ? `: ${detail}` : ""}`), { exitCode: code, signal: signalName, stdout, stderr }));
      });
    });

    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

export const __test__ = { stripAnsi, buildSafeEnv, activeChildren };
