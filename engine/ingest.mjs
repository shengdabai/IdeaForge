import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { constants } from "node:fs";
import { copyFile, mkdir, open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_OUTPUT_BYTES, runProcess } from "./run-process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const INPUTS_DIR = path.join(ROOT, "inputs");

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MiB
export const MAX_FETCH_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_REDIRECT_HOPS = 5;

export const RASTER_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".tif", ".heic"]);
export const SVG_EXTENSIONS = new Set([".svg"]);
const IMAGE_EXTENSIONS = new Set([...RASTER_IMAGE_EXTENSIONS, ...SVG_EXTENSIONS]);

// Firecrawl v2 scrape endpoint keeps data.markdown.
const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function stripBrackets(hostname) {
  const value = String(hostname || "").trim().toLowerCase();
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}

function parseIpv4Octets(address) {
  const parts = String(address || "").split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isUnsafeIpv4Octets([a, b, c]) {
  if (a === 0) return true; // 0.0.0.0/8 unspecified / this network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(rawAddress) {
  const withoutZone = String(rawAddress || "").split("%")[0].toLowerCase();
  if (!withoutZone) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1).
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const nums = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      nums.push(Number.parseInt(token, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]);
  const right = parseSide(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isUnsafeIp(rawAddress) {
  const cleaned = stripBrackets(rawAddress).split("%")[0];
  const version = isIP(cleaned);
  if (version === 4) {
    const octets = parseIpv4Octets(cleaned);
    return !octets || isUnsafeIpv4Octets(octets);
  }
  if (version === 6) {
    const g = parseIpv6Groups(cleaned);
    if (!g) return true;
    // ::/96 covers unspecified (::), loopback (::1), and deprecated IPv4-compatible addresses.
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    // ::ffff:0:0/96 IPv4-mapped IPv6 addresses (always reject to avoid IPv4 filter bypasses).
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return true;
    // ::ffff:0:0:0/96 IPv4-translated addresses.
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
    // fc00::/7 Unique Local Addresses (ULA).
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 Link-Local & fec0::/10 deprecated Site-Local.
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 Multicast.
    if ((g[0] & 0xff00) === 0xff00) return true;
    // 100::/64 Discard-Only.
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2001::/32 Teredo & 2001:db8::/32 Documentation.
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;
    // 64:ff9b::/96 NAT64 well-known prefix -> inspect embedded IPv4.
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const octets = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff];
      return isUnsafeIpv4Octets(octets);
    }
    // 2002::/16 6to4 -> inspect embedded IPv4 in g[1], g[2].
    if (g[0] === 0x2002) {
      const octets = [g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff];
      return isUnsafeIpv4Octets(octets);
    }
    return false;
  }
  return true;
}

function isBlockedHostname(hostname) {
  const host = stripBrackets(hostname).replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (host === "metadata" || host === "metadata.google.internal") return true;
  return false;
}

async function defaultResolveDns(hostname) {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

export async function assertSafeUrl(rawUrl, { resolveDns = defaultResolveDns } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked URL protocol "${parsed.protocol}". Only http and https are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL containing embedded credentials.");
  }
  if (/[\u0000-\u001f\u007f]/.test(parsed.href)) {
    throw new Error("Blocked URL containing control characters.");
  }
  const hostname = stripBrackets(parsed.hostname);
  if (isBlockedHostname(hostname)) {
    throw new Error(`Blocked non-public host: ${hostname}`);
  }

  const literalVersion = isIP(hostname);
  if (literalVersion) {
    if (isUnsafeIp(hostname)) {
      throw new Error(`Blocked private or non-public IP address: ${hostname}`);
    }
    return {
      url: parsed.toString(),
      hostname,
      port: parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
      address: hostname,
      family: literalVersion,
      isLiteralIp: true,
    };
  }

  let resolved;
  try {
    resolved = await resolveDns(hostname);
  } catch (error) {
    throw new Error(`DNS resolution failed for ${hostname}: ${error.message}`);
  }
  const records = Array.isArray(resolved) ? resolved : [];
  if (!records.length) {
    throw new Error(`DNS returned no addresses for ${hostname}.`);
  }
  for (const entry of records) {
    const ip = typeof entry === "string" ? entry : entry?.address;
    if (!ip || isUnsafeIp(ip)) {
      throw new Error(`Blocked URL resolving to private or non-public IP (${ip || "unknown"}).`);
    }
  }
  const first = records[0];
  const address = typeof first === "string" ? first : first.address;
  const family = typeof first === "string" ? isIP(first) : (first.family || isIP(address));
  return {
    url: parsed.toString(),
    hostname,
    port: parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
    address,
    family,
    isLiteralIp: false,
  };
}

function isWithinDirectory(candidatePath, baseDir) {
  const rel = path.relative(baseDir, candidatePath);
  return Boolean(rel) && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel);
}

export function looksLikeImagePath(input) {
  const value = String(input || "").trim();
  if (!value || /^https?:\/\//i.test(value) || value.includes("\n") || value.length > 1024) return false;
  return IMAGE_EXTENSIONS.has(path.extname(value).toLowerCase());
}

export async function resolveImagePath(input, { restrictToWorkspace = false } = {}) {
  // The dashboard has no shell to expand "~/Pictures/x.png"; expand it here.
  const raw = String(input || "").trim();
  if (!raw || raw.includes("\0")) return "";
  const value = expandHomePath(raw);
  const candidates = restrictToWorkspace
    ? [path.resolve(ROOT, value)]
    : [...new Set([path.resolve(ROOT, value), path.resolve(value)])];
  const realRoot = restrictToWorkspace ? await realpath(ROOT) : "";

  for (const candidate of candidates) {
    if (!IMAGE_EXTENSIONS.has(path.extname(candidate).toLowerCase())) continue;
    try {
      if (restrictToWorkspace) {
        if (!isWithinDirectory(candidate, ROOT)) continue;
        const resolved = await realpath(candidate);
        if (!isWithinDirectory(resolved, realRoot)) continue;
        if ((await stat(resolved)).isFile()) return resolved;
      } else if ((await stat(candidate)).isFile()) {
        return candidate;
      }
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EACCES"].includes(error.code)) throw error;
    }
  }
  return "";
}

function safePart(input, fallback = "input") {
  const cleaned = String(input || "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\-_]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  let bounded = "";
  // Timestamp, UUID and extension must also fit a 255-byte filename.
  for (const character of [...cleaned].slice(0, 64)) {
    if (Buffer.byteLength(bounded + character) > 180) break;
    bounded += character;
  }
  return bounded || fallback;
}

// Expand a leading "~" or "~/" to the home directory. Shells do this for CLI
// arguments; the dashboard and programmatic callers pass the raw string.
export function expandHomePath(input) {
  const value = String(input || "");
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

function timestampSlug(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

async function ensureInputsDir() {
  await mkdir(INPUTS_DIR, { recursive: true });
}

async function archiveRecord(record, label, { inputsDir = INPUTS_DIR } = {}) {
  await mkdir(inputsDir, { recursive: true });
  const file = path.join(inputsDir, `${timestampSlug(new Date(record.fetchedAt))}-${safePart(label)}-${randomUUID()}.json`);
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  return file;
}

export function readFirecrawlKey() {
  const candidates = [
    process.env.FIRECRAWL_API_KEY,
    process.env.FIRECRAWL_KEY,
    process.env.FC_API_KEY,
  ].filter(Boolean);
  return candidates[0] || "";
}

export function isWechatUrl(url) {
  try {
    const hostname = stripBrackets(new URL(url).hostname).replace(/\.+$/, "");
    return hostname === "mp.weixin.qq.com" || hostname.endsWith(".mp.weixin.qq.com");
  } catch {
    return false;
  }
}

// The API key travels in a curl config read from stdin (`-K -`), so it never
// appears in the process table (`ps`) or in a crash report's argv. Inside a
// quoted config value curl unescapes backslash sequences and a quote or line
// break ends the value, so a key containing those cannot be delivered intact.
export function firecrawlCurlInvocation(url, key, { endpoint = FIRECRAWL_SCRAPE_URL } = {}) {
  if (/[\r\n"\\]/u.test(String(key))) throw new Error("Firecrawl API key contains characters that cannot be passed safely.");
  const body = JSON.stringify({ url, formats: ["markdown"], onlyMainContent: true });
  return {
    command: "curl",
    args: [
      "-sS",
      "--fail",
      "-K",
      "-",
      "--proto",
      "=http,https",
      "--proto-redir",
      "=http,https",
      "--globoff",
      "--max-filesize",
      String(MAX_FETCH_BYTES),
      "-X",
      "POST",
      "-H",
      "Content-Type: application/json",
      "--data",
      body,
      "--",
      endpoint,
    ],
    input: `header = "Authorization: Bearer ${key}"\n`,
  };
}

async function fetchWithFirecrawl(url, key, { signal } = {}) {
  if (/[\r\n]/.test(key)) throw new Error("Firecrawl API key must not contain line breaks.");
  const invocation = firecrawlCurlInvocation(url, key);
  const result = await runProcess(invocation.command, invocation.args, {
    input: invocation.input,
    timeoutMs: 90_000,
    maxStdoutBytes: MAX_FETCH_BYTES,
    signal,
  });
  const parsed = JSON.parse(result.stdout);
  const data = parsed.data || parsed;
  const rawContent = data.markdown || data.content || data.html || "";
  if (!rawContent.trim()) throw new Error("Firecrawl returned empty content.");
  return {
    title: data.metadata?.title || data.title || new URL(url).hostname,
    rawContent,
  };
}

const NAMED_ENTITIES = { ldquo: "\u201C", rdquo: "\u201D", lsquo: "\u2018", rsquo: "\u2019", hellip: "\u2026", mdash: "\u2014", ndash: "\u2013", copy: "\u00A9" };

// Decode &#NNN; / &#xHHH; references; an out-of-range code point is left as-is.
function decodeNumericEntity(match, hex, dec) {
  const codePoint = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return match;
  return String.fromCodePoint(codePoint);
}

function decodeBasicEntities(text) {
  // &amp; is decoded last so "&amp;#39;" stays the literal text "&#39;".
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&(ldquo|rdquo|lsquo|rsquo|hellip|mdash|ndash|copy);/g, (match, name) => NAMED_ENTITIES[name] ?? match)
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));/gi, decodeNumericEntity)
    .replace(/&amp;/gi, "&");
}

function htmlToText(html) {
  const title = decodeBasicEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim();
  const body = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|main|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const rawContent = decodeBasicEntities(body)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, rawContent };
}

export function buildSafeCurlArgs(checkedUrl) {
  const args = [
    "-sS",
    "-i",
    "--proto",
    "=http,https",
    "--proto-redir",
    "=http,https",
    "--globoff",
    "--max-filesize",
    String(MAX_FETCH_BYTES),
    "--max-time",
    "30",
    "-A",
    "IdeaForge/2.0 (+local)",
  ];
  if (!checkedUrl.isLiteralIp && checkedUrl.address) {
    const pinnedIp = checkedUrl.address.includes(":") ? `[${checkedUrl.address}]` : checkedUrl.address;
    args.push("--resolve", `${checkedUrl.hostname}:${checkedUrl.port}:${pinnedIp}`);
  }
  args.push("--", checkedUrl.url);
  return args;
}

function parseHttpResponse(rawOutput) {
  let rest = String(rawOutput || "");
  let status = 0;
  let headersText = "";

  // Peel off 1xx interim header blocks (e.g. HTTP/1.1 100 Continue).
  while (/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(rest)) {
    const sep = rest.match(/\r?\n\r?\n/);
    if (!sep) {
      headersText = rest;
      rest = "";
      break;
    }
    headersText = rest.slice(0, sep.index);
    rest = rest.slice(sep.index + sep[0].length);
    const statusLine = headersText.split(/\r?\n/, 1)[0] || "";
    const statusMatch = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i);
    status = statusMatch ? Number(statusMatch[1]) : 0;
    if (status < 100 || status >= 200) break;
  }

  const headers = new Map();
  for (const line of headersText.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers.set(key, val);
  }
  return { status, headers, body: rest };
}

export async function fetchWithCurl(url, { resolveDns = defaultResolveDns, execProcess = runProcess, signal } = {}) {
  let currentUrl = String(url || "").trim();
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const checked = await assertSafeUrl(currentUrl, { resolveDns });
    const args = buildSafeCurlArgs(checked);
    const result = await execProcess("curl", args, {
      timeoutMs: 45_000,
      maxStdoutBytes: MAX_FETCH_BYTES,
      maxStderrBytes: DEFAULT_MAX_OUTPUT_BYTES,
      signal,
    });
    const { status, headers, body } = parseHttpResponse(result.stdout);
    if (status >= 300 && status < 400 && headers.has("location")) {
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(`Too many redirects (exceeded max ${MAX_REDIRECT_HOPS} hops).`);
      }
      const nextLocation = headers.get("location");
      currentUrl = new URL(nextLocation, checked.url).toString();
      continue;
    }
    if (status >= 400) {
      throw new Error(`HTTP ${status} fetching URL.`);
    }
    const contentSource = status === 0 ? result.stdout : body;
    const extracted = htmlToText(contentSource);
    if (!extracted.rawContent) throw new Error("curl fetched the URL but no readable text was extracted.");
    return {
      title: extracted.title || new URL(checked.url).hostname,
      rawContent: extracted.rawContent,
      finalUrl: checked.url,
    };
  }
  throw new Error(`Too many redirects (exceeded max ${MAX_REDIRECT_HOPS} hops).`);
}

async function ingestUrl(input, { signal, resolveDns } = {}) {
  const checked = await assertSafeUrl(input, { resolveDns });
  const url = checked.url;
  const key = readFirecrawlKey();
  let fetched;
  const firecrawlRequired = isWechatUrl(url);
  if (key) {
    try {
      fetched = await fetchWithFirecrawl(url, key, { signal });
    } catch (error) {
      if (error?.aborted) throw error;
      if (firecrawlRequired) {
        throw new Error(`WeChat/mp.weixin.qq.com links require Firecrawl, but Firecrawl failed: ${error.message}`);
      }
      fetched = await fetchWithCurl(url, { signal, resolveDns });
      fetched.rawContent = `Firecrawl failed, curl fallback used. Firecrawl error: ${error.message}\n\n${fetched.rawContent}`;
    }
  } else if (firecrawlRequired) {
    throw new Error("WeChat/mp.weixin.qq.com links require Firecrawl. Set the FIRECRAWL_API_KEY environment variable.");
  } else {
    fetched = await fetchWithCurl(url, { signal, resolveDns });
  }

  const record = {
    type: "url",
    sourceUrl: url,
    title: fetched.title,
    rawContent: fetched.rawContent,
    fetchedAt: new Date().toISOString(),
  };
  record.archivePath = await archiveRecord(record, fetched.title || new URL(url).hostname);
  return record;
}

export function ollamaBaseUrl() {
  const raw = String(process.env.OLLAMA_HOST || "").trim();
  if (!raw) return "http://127.0.0.1:11434";
  const withScheme = /^https?:\/\//iu.test(raw) ? raw : `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid OLLAMA_HOST value: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked OLLAMA_HOST protocol "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("OLLAMA_HOST must not contain embedded credentials.");
  }
  const hostname = stripBrackets(parsed.hostname);
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (!isLoopback) {
    if (process.env.IDEAFORGE_ALLOW_REMOTE_OLLAMA !== "1") {
      throw new Error(
        `Remote OLLAMA_HOST (${hostname}) is blocked by default. Only loopback (127.0.0.1, localhost, ::1) is allowed unless IDEAFORGE_ALLOW_REMOTE_OLLAMA=1 is set with an https:// endpoint.`,
      );
    }
    if (parsed.protocol !== "https:") {
      throw new Error(
        `Remote OLLAMA_HOST (${hostname}) must use https:// when IDEAFORGE_ALLOW_REMOTE_OLLAMA=1 is enabled.`,
      );
    }
  }
  return withScheme.replace(/\/+$/u, "");
}

export async function validateImageFile(imagePath) {
  const info = await stat(imagePath);
  if (!info.isFile()) {
    throw new Error(`Image input is not a regular file: ${path.basename(imagePath)}`);
  }
  if (info.size === 0) {
    throw new Error(`Image file is empty: ${path.basename(imagePath)}`);
  }
  if (info.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image file exceeds the maximum size of ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB.`);
  }

  const ext = path.extname(imagePath).toLowerCase();
  if (SVG_EXTENSIONS.has(ext)) {
    const svgText = await readFile(imagePath, "utf8");
    const trimmed = svgText.trimStart();
    if (!/^<(?:svg|\?xml)\b/i.test(trimmed) || !/<svg\b/i.test(trimmed)) {
      throw new Error("Invalid SVG file: missing <svg> root element.");
    }
    const decodedSvg = decodeBasicEntities(svgText);
    if (/<script\b/i.test(decodedSvg)
      || /\b(?:javascript|vbscript)\s*:/i.test(decodedSvg)
      || /\bon[a-z]+\s*=/i.test(decodedSvg)
      || /<foreignObject\b/i.test(decodedSvg)
      || /<!ENTITY\b/i.test(decodedSvg)
      || /<(?:image|feImage|use)\b(?:"[^"]*"|'[^']*'|[^'">])*(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/)/i.test(decodedSvg)
      || /@import\b/i.test(decodedSvg)
      || /url\(\s*["']?\s*(?:https?:|\/\/)/i.test(decodedSvg)) {
      throw new Error("Rejected SVG file containing active scripts, external references, event handlers, foreignObject, or XML entities.");
    }
    return { kind: "svg", size: info.size };
  }

  if (!RASTER_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported image extension: ${ext}`);
  }

  // Read header bytes only to reject SVG/HTML documents disguised with a raster extension.
  const handle = await open(imagePath, "r");
  try {
    const header = Buffer.alloc(Math.min(512, info.size));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const headText = header.subarray(0, bytesRead).toString("utf8").trimStart();
    if (/^<(?:!doctype|html|svg|script|\?xml)\b/i.test(headText)) {
      throw new Error("Rejected raster image containing HTML/XML/SVG markup.");
    }
  } finally {
    await handle.close();
  }
  return { kind: "raster", size: info.size };
}

async function describeImageWithOllama(imagePath, { signal } = {}) {
  await validateImageFile(imagePath);
  const model = process.env.IDEAFORGE_VISION_MODEL || process.env.OLLAMA_VISION_MODEL || "qwen2.5vl:7b";
  const imageBase64 = await readFile(imagePath, "base64");
  const payload = JSON.stringify({
    model,
    prompt:
      "请用中文读取这张图片：1) 描述画面内容；2) 尽量提取图片中的文字/OCR；3) 如果有图表，请说明结构和结论。",
    images: [imageBase64],
    stream: false,
  });
  // The base64 image goes through stdin: as an argv entry it exceeds the 1 MiB
  // argument limit for any photo above ~700 KB and curl never starts (E2BIG).
  const result = await runProcess(
    "curl",
    [
      "-sS",
      "--fail",
      "--proto",
      "=http,https",
      "--proto-redir",
      "=http,https",
      "--globoff",
      "--max-filesize",
      String(MAX_FETCH_BYTES),
      "-H",
      "Content-Type: application/json",
      "--data-binary",
      "@-",
      "--",
      `${ollamaBaseUrl()}/api/generate`,
    ],
    { input: payload, timeoutMs: 120_000, maxStdoutBytes: MAX_FETCH_BYTES, signal },
  );
  const parsed = JSON.parse(result.stdout);
  const description = String(parsed.response || "").trim();
  // An empty description would be archived and then fail much later in
  // buildPrompt with "empty ingested content"; fail here so ingestImage can
  // fall back to the path-only note instead.
  if (!description) throw new Error(`ollama vision model "${model}" returned an empty description.`);
  return description;
}

function relativeOrBasename(filePath) {
  if (!filePath) return "";
  const rel = path.relative(ROOT, path.resolve(filePath));
  if (rel && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return path.basename(filePath);
}

async function ingestImage(input, { restrictToWorkspace = false, signal } = {}) {
  const imagePath = await resolveImagePath(input, { restrictToWorkspace });
  if (!imagePath) throw new Error("Image input is not an accessible image file.");
  await validateImageFile(imagePath);
  await ensureInputsDir();
  const archivedImage = path.join(INPUTS_DIR, `${timestampSlug()}-${safePart(path.basename(imagePath), "image")}-${randomUUID()}${path.extname(imagePath)}`);
  await copyFile(imagePath, archivedImage, constants.COPYFILE_EXCL);

  let rawContent = "";
  try {
    rawContent = await describeImageWithOllama(imagePath, { signal });
  } catch (error) {
    if (error?.aborted) throw error;
    // Never embed absolute host paths in rawContent (which feeds LLM prompts).
    rawContent = [
      "图片采集说明：本地多模态 Ollama 读取失败，已归档图片供参考。",
      `原图文件名：${path.basename(imagePath)}`,
      `归档文件：${relativeOrBasename(archivedImage)}`,
      `失败原因：${error.message}`,
    ].join("\n");
  }

  const record = {
    type: "image",
    title: path.basename(imagePath),
    rawContent: rawContent.trim(),
    imagePath,
    archivedImage,
    fetchedAt: new Date().toISOString(),
  };
  record.archivePath = await archiveRecord(record, path.basename(imagePath));
  return record;
}

async function ingestText(input) {
  const rawContent = String(input || "").trim();
  if (!rawContent) throw new Error("Text input is empty.");
  const title = rawContent.split(/\r?\n/)[0].slice(0, 60);
  const record = {
    type: "text",
    title,
    rawContent,
    fetchedAt: new Date().toISOString(),
  };
  record.archivePath = await archiveRecord(record, title);
  return record;
}

export async function ingest(input, type, options = {}) {
  if (!input || !String(input).trim()) throw new Error("Input is empty.");
  switch (type) {
    case "url":
      return ingestUrl(String(input).trim(), options);
    case "image":
      return ingestImage(String(input).trim(), options);
    case "text":
      return ingestText(String(input));
    default:
      throw new Error(`Unsupported ingest type "${type}". Expected url, image, or text.`);
  }
}

export const __test__ = {
  htmlToText,
  safePart,
  fetchWithFirecrawl,
  fetchWithCurl,
  archiveRecord,
  describeImageWithOllama,
  isUnsafeIp,
  assertSafeUrl,
  isWechatUrl,
  buildSafeCurlArgs,
  parseHttpResponse,
  validateImageFile,
  relativeOrBasename,
};
