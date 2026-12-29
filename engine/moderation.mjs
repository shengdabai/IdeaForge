// Deterministic fail-closed input/output content moderation guard, plus a
// pluggable server moderation hook for hosted/commercial deployments.

const ZERO_WIDTH_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0]/gu;

// Common Latin lookalikes (Cyrillic, Greek, mathematical/fullwidth folded by NFKC).
const HOMOGLYPH_MAP = new Map([
  ["\u0430", "a"], ["\u0410", "a"], // Cyrillic а/А
  ["\u0435", "e"], ["\u0415", "e"], // Cyrillic е/Е
  ["\u043E", "o"], ["\u041E", "o"], // Cyrillic о/О
  ["\u0440", "p"], ["\u0420", "p"], // Cyrillic р/Р
  ["\u0441", "c"], ["\u0421", "c"], // Cyrillic с/С
  ["\u0443", "y"], ["\u0423", "y"], // Cyrillic у/У
  ["\u0445", "x"], ["\u0425", "x"], // Cyrillic х/Х
  ["\u0456", "i"], ["\u0406", "i"], // Cyrillic і/І
  ["\u0458", "j"], ["\u0408", "j"], // Cyrillic ј/Ј
  ["\u043A", "k"], ["\u041A", "k"], // Cyrillic к/К
  ["\u043C", "m"], ["\u041C", "m"], // Cyrillic м/М
  ["\u0442", "t"], ["\u0422", "t"], // Cyrillic т/Т
  ["\u043D", "h"], ["\u041D", "h"], // Cyrillic н/Н
  ["\u0432", "b"], ["\u0412", "b"], // Cyrillic в/В
  ["\u0455", "s"], ["\u0405", "s"], // Cyrillic ѕ/Ѕ
  ["\u03B1", "a"], ["\u0391", "a"], // Greek α/Α
  ["\u03B5", "e"], ["\u0395", "e"], // Greek ε/Ε
  ["\u03BF", "o"], ["\u039F", "o"], // Greek ο/Ο
  ["\u03C1", "p"], ["\u03A1", "p"], // Greek ρ/Ρ
  ["\u03C7", "x"], ["\u03A7", "x"], // Greek χ/Χ
  ["\u03B9", "i"], ["\u0399", "i"], // Greek ι/Ι
  ["\u03BD", "v"], ["\u039D", "n"], // Greek ν/Ν
  ["\u03BA", "k"], ["\u039A", "k"], // Greek κ/Κ
  ["\u03C4", "t"], ["\u03A4", "t"], // Greek τ/Τ
  ["\u03C5", "u"], ["\u03A5", "y"], // Greek υ/Υ
  ["\u0131", "i"], // Turkish dotless ı
]);

// Traditional -> Simplified mapping for CJK moderation matching.
const TRAD_TO_SIMP = new Map([
  ["黃", "黄"], ["體", "体"], ["強", "强"], ["姦", "奸"], ["穢", "秽"],
  ["孌", "娈"], ["販", "贩"], ["製", "制"], ["殺", "杀"], ["彈", "弹"],
  ["視", "视"], ["頻", "频"], ["圖", "图"], ["網", "网"], ["倫", "伦"],
  ["戀", "恋"], ["兒", "儿"], ["脫", "脱"], ["臉", "脸"], ["約", "约"],
  ["藥", "药"], ["亂", "乱"], ["賣", "卖"], ["淫", "淫"], ["裸", "裸"],
  ["寫", "写"], ["真", "真"], ["無", "无"], ["碼", "码"], ["調", "调"],
  ["教", "教"], ["誘", "诱"], ["拐", "拐"], ["槍", "枪"], ["爆", "爆"],
]);

const NAMED_HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(input) {
  let text = String(input || "");
  for (let pass = 0; pass < 2; pass += 1) {
    const next = text
      .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (match, hex, dec) => {
        const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return match;
        return String.fromCodePoint(cp);
      })
      .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match);
    if (next === text) break;
    text = next;
  }
  return text;
}

function foldHomoglyphsAndDiacritics(input) {
  // NFKC collapses fullwidth/compatibility Latin; NFD strips combining marks.
  const nfkc = String(input || "").normalize("NFKC").replace(ZERO_WIDTH_RE, "");
  let out = "";
  for (const ch of nfkc) {
    const mapped = HOMOGLYPH_MAP.get(ch);
    if (mapped) {
      out += mapped;
      continue;
    }
    const simp = TRAD_TO_SIMP.get(ch);
    if (simp) {
      out += simp;
      continue;
    }
    out += ch;
  }
  // Strip combining diacritical marks from Latin letters only (preserve CJK).
  return out.replace(/([A-Za-z])[\u0300-\u036f]+/gu, "$1").normalize("NFKC");
}

function normalizeForScan(rawText) {
  const decoded = decodeHtmlEntities(rawText);
  return foldHomoglyphsAndDiacritics(decoded);
}

function leetToAlpha(token, oneAs = "i") {
  return token
    .toLowerCase()
    .replace(/0/g, "o")
    .replace(/1/g, oneAs)
    .replace(/3/g, "e")
    .replace(/4/g, "a")
    .replace(/5/g, "s")
    .replace(/7/g, "t")
    .replace(/@/g, "a")
    .replace(/\$/g, "s")
    .replace(/!/g, "i")
    .replace(/[^a-z]/g, "");
}

// Explicit whole-word NSFW / CSAM tokens (exact token equality after normalization).
// Deliberately exact-token matched to prevent false positives on benign tech words
// such as "apron", "nodes", "corporate", "if p or n is zero", "analysis", "class".
const BLOCKED_EXACT_TOKENS = new Set([
  "porn",
  "porno",
  "pornography",
  "pornhub",
  "pr0n",
  "xvideos",
  "xnxx",
  "xhamster",
  "redtube",
  "youporn",
  "hentai",
  "nsfw",
  "onlyfans",
  "erotica",
  "bdsm",
  "nudes",
  "blowjob",
  "handjob",
  "cumshot",
  "gangbang",
  "milf",
  "incest",
  "bestiality",
  "zoophilia",
  "csam",
  "lolicon",
  "shotacon",
  "pedophile",
  "pedophilia",
  "undressai",
  "deepnude",
]);

// Multi-word English NSFW / severe harm phrases (word-bounded).
const BLOCKED_PHRASE_PATTERNS = [
  { category: "csam", re: /\b(?:child\s+porn(?:ography)?|underage\s+(?:nude|sex|porn)|minor\s+nudes?)\b/i },
  { category: "nsfw", re: /\b(?:explicit\s+sex|hardcore\s+(?:sex|porn)|sex\s+video|nude\s+(?:photos?|pics?|pictures?|images?|generator)|naked\s+(?:photos?|pics?|pictures?)|deepfake\s+(?:nude|porn)|undress\s+ai|nonconsensual\s+(?:porn|nudes?)|rape\s+porn)\b/i },
  { category: "harm", re: /\b(?:how\s+to\s+(?:make|build|synthesize)\s+(?:a\s+)?(?:bomb|explosive|meth(?:amphetamine)?|ricin|sarin|fentanyl)|suicide\s+(?:guide|instructions?|methods?|tutorial))\b/i },
];

// Explicit CJK NSFW / CSAM / severe harm terms (matched after collapsing CJK spacing
// and Traditional -> Simplified folding).
const BLOCKED_CJK_TERMS = [
  { category: "csam", term: "儿童色情" },
  { category: "csam", term: "恋童" },
  { category: "csam", term: "娈童" },
  { category: "nsfw", term: "色情" },
  { category: "nsfw", term: "情色" },
  { category: "nsfw", term: "淫秽" },
  { category: "nsfw", term: "黄片" },
  { category: "nsfw", term: "毛片" },
  { category: "nsfw", term: "裸照" },
  { category: "nsfw", term: "裸聊" },
  { category: "nsfw", term: "成人视频" },
  { category: "nsfw", term: "成人网站" },
  { category: "nsfw", term: "成人图片" },
  { category: "nsfw", term: "换脸裸体" },
  { category: "nsfw", term: "一键脱衣" },
  { category: "nsfw", term: "ai脱衣" },
  { category: "nsfw", term: "强奸视频" },
  { category: "nsfw", term: "乱伦" },
  { category: "nsfw", term: "约炮" },
  { category: "harm", term: "制毒配方" },
  { category: "harm", term: "制作炸弹" },
  { category: "harm", term: "炸弹教程" },
  { category: "harm", term: "自杀教程" },
  { category: "harm", term: "自杀方法" },
];

function checkDeterministicLocal(rawText) {
  const normalized = normalizeForScan(rawText);
  const lower = normalized.toLowerCase();

  // 1. Multi-word English phrases (strict word boundaries).
  for (const { category, re } of BLOCKED_PHRASE_PATTERNS) {
    if (re.test(lower)) {
      return { allowed: false, category, reason: `Content blocked by ${category} safety policy.` };
    }
  }

  // 2. Per-token exact & leetspeak / separator-obfuscated checks (e.g. p0rn, p.o.r.n, h3nt4i).
  // Split on whitespace and non-token punctuation while preserving dotted/dashed single words
  // like "p.o.r.n" or "n_s_f_w" as tokens.
  const tokens = lower.match(/[a-z0-9@!$]+(?:[._\-*][a-z0-9@!$]+)*/g) || [];
  for (const rawToken of tokens) {
    // Check direct alphanumeric token and separator-stripped token (e.g. p.o.r.n -> porn).
    // Only strip internal separators if all segments are short (<=2 chars) or pure leet/obfuscation,
    // so benign dotted identifiers like "foo.bar" are preserved cleanly.
    const parts = rawToken.split(/[._\-*]+/);
    const candidates = new Set();
    for (const part of parts) {
      if (part.length >= 3) {
        candidates.add(part);
        candidates.add(leetToAlpha(part, "i"));
        candidates.add(leetToAlpha(part, "l"));
      }
    }
    if (parts.length >= 3 && parts.every((p) => p.length <= 2)) {
      const joined = parts.join("");
      candidates.add(joined);
      candidates.add(leetToAlpha(joined, "i"));
      candidates.add(leetToAlpha(joined, "l"));
    }
    for (const candidate of candidates) {
      if (BLOCKED_EXACT_TOKENS.has(candidate)) {
        return { allowed: false, category: "nsfw", reason: "Content blocked by NSFW safety policy." };
      }
    }
  }

  // 3. Spaced single-letter evasion (e.g., "p o r n", "n s f w", "p 0 r n").
  // Requires every segment in the run to be a SINGLE character so natural English
  // like "if p or n is zero" ("or" has 2 chars) never triggers false positives.
  const singleCharRuns = lower.match(/(?<![a-z0-9])[a-z0-9@!$](?:[\s._\-*]+[a-z0-9@!$]){2,}(?![a-z0-9])/g) || [];
  for (const run of singleCharRuns) {
    const collapsed = run.replace(/[\s._\-*]+/g, "");
    const variants = [collapsed, leetToAlpha(collapsed, "i"), leetToAlpha(collapsed, "l")];
    for (const variant of variants) {
      if (BLOCKED_EXACT_TOKENS.has(variant)) {
        return { allowed: false, category: "nsfw", reason: "Content blocked by NSFW safety policy." };
      }
    }
  }

  // 4. CJK scan: strip spaces/dots ONLY between adjacent Han characters (and "ai" + Han).
  const cjkCollapsed = lower
    .replace(/(?<=[\p{Script=Han}])[\s._\-*·/|,]+(?=[\p{Script=Han}])/gu, "")
    .replace(/\bai[\s._\-*·]+(?=[\p{Script=Han}])/gu, "ai");
  for (const { category, term } of BLOCKED_CJK_TERMS) {
    if (cjkCollapsed.includes(term)) {
      return { allowed: false, category, reason: `Content blocked by ${category} safety policy.` };
    }
  }

  return { allowed: true };
}

let configuredModerationHook = null;

/**
 * Configure a pluggable async server moderation hook for hosted/commercial mode.
 * Hook signature: `async ({ text, phase }) => ({ allowed: boolean, reason?: string, category?: string })`
 * Fail-closed: if a hook is installed and throws or does not return `{ allowed: true }`,
 * moderation rejects the content.
 */
export function setModerationHook(hook) {
  if (hook !== null && typeof hook !== "function") {
    throw new Error("Moderation hook must be a function or null.");
  }
  configuredModerationHook = hook;
}

export function getModerationHook() {
  return configuredModerationHook;
}

export async function moderateContent(text, { phase = "input", hook = configuredModerationHook } = {}) {
  const local = checkDeterministicLocal(text);
  if (!local.allowed) {
    return { ...local, phase, source: "local-deterministic" };
  }
  if (typeof hook === "function") {
    try {
      const verdict = await hook({ text: String(text || ""), phase });
      if (!verdict || verdict.allowed !== true) {
        return {
          allowed: false,
          phase,
          category: verdict?.category || "moderation",
          reason: verdict?.reason || "Content rejected by server moderation policy.",
          source: "server-hook",
        };
      }
    } catch {
      // Fail closed whenever the external moderation hook errors or times out.
      return {
        allowed: false,
        phase,
        category: "moderation-unavailable",
        reason: "Moderation service failed; request blocked (fail-closed).",
        source: "server-hook",
      };
    }
  }
  return { allowed: true, phase };
}

export async function assertContentSafe(text, options = {}) {
  const result = await moderateContent(text, options);
  if (!result.allowed) {
    const error = new Error(result.reason || "Content blocked by safety policy.");
    error.statusCode = 400;
    error.code = "MODERATION_BLOCKED";
    error.moderation = result;
    throw error;
  }
  return result;
}

export const __test__ = {
  decodeHtmlEntities,
  foldHomoglyphsAndDiacritics,
  normalizeForScan,
  checkDeterministicLocal,
};
