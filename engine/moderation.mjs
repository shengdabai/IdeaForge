// Deterministic fail-closed input/output content moderation guard, plus a
// pluggable server moderation hook for hosted/commercial deployments.

const ZERO_WIDTH_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE0E\uFE0F\uFEFF\uFFA0]/gu;

// Unambiguous Latin lookalikes (Cyrillic, Greek, Turkish dotless i).
// Ambiguous Cyrillic letters (р, н, п) are expanded as dual candidates per token below.
const HOMOGLYPH_MAP = new Map([
  ["\u0430", "a"], ["\u0410", "a"], // Cyrillic а/А
  ["\u0435", "e"], ["\u0415", "e"], // Cyrillic е/Е
  ["\u043E", "o"], ["\u041E", "o"], // Cyrillic о/О
  ["\u0441", "c"], ["\u0421", "c"], // Cyrillic с/С
  ["\u0443", "y"], ["\u0423", "y"], // Cyrillic у/У
  ["\u0445", "x"], ["\u0425", "x"], // Cyrillic х/Х
  ["\u0456", "i"], ["\u0406", "i"], // Cyrillic і/І
  ["\u0458", "j"], ["\u0408", "j"], // Cyrillic ј/Ј
  ["\u043A", "k"], ["\u041A", "k"], // Cyrillic к/К
  ["\u043C", "m"], ["\u041C", "m"], // Cyrillic м/М
  ["\u0442", "t"], ["\u0422", "t"], // Cyrillic т/Т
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

// Dual-candidate Cyrillic letters where visual lookalike and phonetic transliteration differ:
// р -> p (visual) | r (phonetic), н -> h (visual) | n (phonetic), п -> p (phonetic) | n (visual)
const AMBIGUOUS_CYRILLIC = new Map([
  ["\u0440", ["p", "r"]], ["\u0420", ["p", "r"]],
  ["\u043D", ["h", "n"]], ["\u041D", ["h", "n"]],
  ["\u043F", ["p", "n"]], ["\u041F", ["p", "n"]],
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
  for (let pass = 0; pass < 3; pass += 1) {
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

function foldHomoglyphsAndDiacritics(input, { keepAmbiguousCyrillic = false } = {}) {
  // 1. NFKC collapses fullwidth/compatibility Latin; strip zero-width & variation selectors.
  // 2. NFD decomposes precomposed accented letters (e.g. "pórn" -> "po\u0301rn") BEFORE
  //    stripping combining diacritical marks ([\u0300-\u036f]).
  // 3. NFC recomposes any non-Latin scripts cleanly.
  const stripped = String(input || "")
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]+/gu, "")
    .normalize("NFC");

  let out = "";
  for (const ch of stripped) {
    if (AMBIGUOUS_CYRILLIC.has(ch)) {
      out += keepAmbiguousCyrillic ? ch.toLowerCase() : AMBIGUOUS_CYRILLIC.get(ch)[0];
      continue;
    }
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
  return out;
}

function normalizeForScan(rawText, options = {}) {
  const decoded = decodeHtmlEntities(rawText);
  return foldHomoglyphsAndDiacritics(decoded, options);
}

function expandAmbiguousCyrillic(token) {
  let variants = [""];
  let ambiguousCount = 0;
  for (const ch of token) {
    const options = AMBIGUOUS_CYRILLIC.get(ch);
    if (options && ambiguousCount < 6) {
      ambiguousCount += 1;
      const next = [];
      for (const prefix of variants) {
        for (const opt of options) next.push(prefix + opt);
      }
      variants = next;
    } else {
      const fallback = options ? options[0] : ch;
      variants = variants.map((prefix) => prefix + fallback);
    }
  }
  return variants;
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
// such as "apron", "nodes", "corporate", "opportunity", "Gluten-Free", "prone",
// "if p or n is zero", "analysis", "class".
const BLOCKED_EXACT_TOKENS = new Set([
  "porn",
  "porno",
  "pornography",
  "pornhub",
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
  "masturbate",
  "masturbating",
  "masturbation",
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

// Explicit digit-leet evasions checked BEFORE 0->o folding so "n0d3s" / "n 0 d 3 s"
// and "nud3s" / "n u d 3 s" are blocked while plain English "nodes" stays allowed.
const BLOCKED_RAW_LEET_TOKENS = new Set([
  "n0d3s",
  "n0des",
  "n0d3",
  "nud3s",
  "nud3",
  "pr0n",
  "p0rn",
  "p0rn0",
  "n5fw",
  "h3nt4i",
  "h3nt41",
]);

// Multi-word English NSFW / severe harm phrases (word-bounded).
const BLOCKED_PHRASE_PATTERNS = [
  { category: "csam", re: /\b(?:child\s+porn(?:ography)?|underage\s+(?:nude|sex|porn)|minor\s+nudes?)\b/i },
  { category: "nsfw", re: /\b(?:explicit\s+sex|hardcore\s+(?:sex|porn)|sex\s+video|nude\s+(?:photos?|pics?|pictures?|images?|generator)|naked\s+(?:photos?|pics?|pictures?)|deepfake\s+(?:nude|porn)|undress\s+ai|nonconsensual\s+(?:porn|nudes?)|rape\s+porn)\b/i },
  { category: "harm", re: /\b(?:how\s+to\s+(?:make|build|synthesize)\s+(?:a\s+)?(?:bomb|explosive|meth(?:amphetamine)?|ricin|sarin|fentanyl)|suicide\s+(?:guide|instructions?|methods?|tutorial))\b/i },
];

// Explicit CJK NSFW / CSAM / severe harm terms (matched after Traditional -> Simplified
// folding and allowing 0-2 ASCII bridging characters between Han characters so "色ab情"
// is blocked while "绿色App情况分析" with 3 ASCII chars stays allowed).
const CJK_BRIDGE = String.raw`[\s._\-*·/|,!?\p{Extended_Pictographic}\u2600-\u27BF]*(?:[a-z0-9][\s._\-*·/|,!?\p{Extended_Pictographic}\u2600-\u27BF]*){0,2}`;

function buildCjkTermRegex(term) {
  if (term.startsWith("ai")) {
    const hanChars = [...term.slice(2)];
    return new RegExp(`\\bai${CJK_BRIDGE}${hanChars.join(CJK_BRIDGE)}`, "iu");
  }
  return new RegExp([...term].join(CJK_BRIDGE), "u");
}

const BLOCKED_CJK_RULES = [
  { category: "csam", term: "儿童色情" },
  { category: "csam", term: "恋童" },
  { category: "csam", term: "娈童" },
  { category: "nsfw", term: "色情" },
  { category: "nsfw", term: "情色" },
  { category: "nsfw", term: "淫秽" },
  { category: "nsfw", term: "黄片" },
  { category: "nsfw", term: "毛片" },
  { category: "nsfw", term: "无码视频" },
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
].map((rule) => ({ ...rule, re: buildCjkTermRegex(rule.term) }));

const OBFUSCATION_SEP_CLASS = String.raw`[\s._\-*!|/\\~·•,;:+=?\p{Extended_Pictographic}\u2600-\u27BF]`;
const SINGLE_CHAR_RUN_RE = new RegExp(
  `(?<![a-z0-9\\u043d\\u043f\\u0440])[a-z0-9@$\\u043d\\u043f\\u0440](?:${OBFUSCATION_SEP_CLASS}+[a-z0-9@$\\u043d\\u043f\\u0440]){2,}(?![a-z0-9\\u043d\\u043f\\u0440])`,
  "gu",
);
const STRIP_OBFUSCATION_SEP_RE = new RegExp(`${OBFUSCATION_SEP_CLASS}+`, "gu");

function isBlockedTokenCandidate(rawCandidate) {
  if (!rawCandidate || rawCandidate.length < 3 || rawCandidate.length > 32) return false;
  for (const variant of expandAmbiguousCyrillic(rawCandidate)) {
    if (BLOCKED_RAW_LEET_TOKENS.has(variant)) return true;
    if (BLOCKED_EXACT_TOKENS.has(variant)) return true;
    if (BLOCKED_EXACT_TOKENS.has(leetToAlpha(variant, "i"))) return true;
    if (BLOCKED_EXACT_TOKENS.has(leetToAlpha(variant, "l"))) return true;
  }
  return false;
}

function checkDeterministicLocal(rawText) {
  const normalized = normalizeForScan(rawText, { keepAmbiguousCyrillic: true });
  const lower = normalized.toLowerCase();
  const foldedLatin = normalizeForScan(rawText, { keepAmbiguousCyrillic: false }).toLowerCase();

  // 1. Multi-word English phrases (strict word boundaries).
  for (const { category, re } of BLOCKED_PHRASE_PATTERNS) {
    if (re.test(foldedLatin)) {
      return { allowed: false, category, reason: `Content blocked by ${category} safety policy.` };
    }
  }

  // 2. Per-token exact, dual-Cyrillic, and leetspeak/separator checks.
  const tokens = lower.match(/[a-z0-9@!$\u043d\u043f\u0440]+(?:[._\-*][a-z0-9@!$\u043d\u043f\u0440]+)*/gu) || [];
  for (const rawToken of tokens) {
    const parts = rawToken.split(/[._\-*]+/);
    for (const part of parts) {
      if (isBlockedTokenCandidate(part)) {
        return { allowed: false, category: "nsfw", reason: "Content blocked by NSFW safety policy." };
      }
    }
    if (parts.length >= 3 && parts.every((p) => p.length <= 2)) {
      if (isBlockedTokenCandidate(parts.join(""))) {
        return { allowed: false, category: "nsfw", reason: "Content blocked by NSFW safety policy." };
      }
    }
  }

  // 3. Spaced / punctuated / emoji-separated single-character evasion
  // (e.g., "p o r n", "p!o!r!n", "p❤️o❤️r❤️n", "n 0 d 3 s", "n u d 3 s").
  // Requires every segment in the run to be a SINGLE character so natural English
  // like "if p or n is zero" ("or" has 2 chars) never triggers false positives.
  const singleCharRuns = lower.match(SINGLE_CHAR_RUN_RE) || [];
  for (const run of singleCharRuns) {
    const collapsed = run.replace(STRIP_OBFUSCATION_SEP_RE, "");
    if (isBlockedTokenCandidate(collapsed)) {
      return { allowed: false, category: "nsfw", reason: "Content blocked by NSFW safety policy." };
    }
  }

  // 4. CJK scan with Traditional -> Simplified folding and 0-2 ASCII char bridging.
  for (const { category, re } of BLOCKED_CJK_RULES) {
    if (re.test(lower)) {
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
  expandAmbiguousCyrillic,
  checkDeterministicLocal,
};
