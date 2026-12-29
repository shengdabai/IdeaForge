import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import vm from "node:vm";
import { serve } from "./forge.mjs";

function luminance(color) {
  const channels = color.slice(1).match(/../g).map((channel) => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(hexA, hexB) {
  const lumA = luminance(hexA);
  const lumB = luminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

test("secondary text and primary buttons have >= 4.5:1 contrast across dark, light, and golden surfaces", async () => {
  const css = await readFile(new URL("../dashboard.css", import.meta.url), "utf8");
  const extractTokens = (block, label) => {
    const get = (name) => {
      const value = block.match(new RegExp(`--${name}:\\s*(#[a-f0-9]{6})`, "i"))?.[1];
      assert.ok(value, `${name} token must exist in ${label}`);
      return value;
    };
    return {
      bg: get("bg"),
      card: get("card"),
      card2: get("card2"),
      ink3: get("ink3"),
      acc: get("acc"),
      acc2: get("acc2"),
      btnInk: get("btn-ink"),
    };
  };

  const darkBlock = css.match(/:root\s*\{([\s\S]*?)\}/)?.[1] || "";
  const lightBlock = css.match(/html\[data-theme="light"\]\s*\{([\s\S]*?)\}/)?.[1] || "";
  assert.ok(darkBlock && lightBlock, "Both dark (:root) and light theme token blocks must exist");

  for (const [label, tokens, extraBg] of [
    ["dashboard dark", extractTokens(darkBlock, "dark"), ["#1a1d29"]],
    ["dashboard light", extractTokens(lightBlock, "light"), []],
  ]) {
    for (const bg of [tokens.bg, tokens.card, tokens.card2, ...extraBg]) {
      const ratio = contrastRatio(tokens.ink3, bg);
      assert.ok(ratio >= 4.5, `${label} --ink3 contrast on ${bg} is ${ratio.toFixed(2)}:1`);
    }
    for (const stop of [tokens.acc, tokens.acc2]) {
      const ratio = contrastRatio(tokens.btnInk, stop);
      assert.ok(ratio >= 4.5, `${label} primary button --btn-ink contrast on ${stop} is ${ratio.toFixed(2)}:1`);
    }
  }

  const golden = await readFile(new URL("../templates/golden.html", import.meta.url), "utf8");
  const gToken = (name) => {
    const value = golden.match(new RegExp(`--${name}:\\s*(#[a-f0-9]{6})`, "i"))?.[1];
    assert.ok(value, `${name} token must exist in golden.html`);
    return value;
  };
  for (const bg of [gToken("bg"), gToken("card"), gToken("card2"), "#1a1d29"]) {
    const ratio = contrastRatio(gToken("ink3"), bg);
    assert.ok(ratio >= 4.5, `golden.html --ink3 contrast on ${bg} is ${ratio.toFixed(2)}:1`);
  }
});

test("dashboard uses external scripts and styles with zero inline code or innerHTML", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../dashboard.js", import.meta.url), "utf8");
  assert.doesNotMatch(html, /<style\b/i, "Dashboard must not embed inline <style>");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "Dashboard must not embed inline <script>");
  assert.doesNotMatch(html, /\bstyle=/i, "Dashboard HTML must not use inline style attributes");
  assert.match(html, /<script src="theme-init\.js"><\/script>\s*<link rel="stylesheet" href="dashboard\.css">/);
  assert.match(html, /<script src="dashboard\.js" defer><\/script>/);
  assert.doesNotMatch(script, /\binnerHTML\b/, "dashboard.js must never use innerHTML");
});

test("generation controls have accessible names and announce status changes", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<textarea\b[^>]*id="inp"[^>]*aria-label="[^"]+"/);
  assert.match(html, /<select\b[^>]*id="engine"[^>]*aria-label="[^"]+"/);
  assert.match(html, /id="status"[^>]*role="status"/);
});

async function dashboardContext() {
  const script = await readFile(new URL("../dashboard.js", import.meta.url), "utf8");
  const elements = new Map();
  const makeElement = (id) => ({
    id,
    value: "",
    textContent: "",
    disabled: false,
    classList: { add() {}, remove() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    replaceChildren(...nodes) {
      this.textContent = nodes.map((n) => (typeof n === "string" ? n : n?.textContent || "")).join("");
    },
  });
  const context = vm.createContext({
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement(id));
        return elements.get(id);
      },
      createElement(tag) {
        return makeElement(tag);
      },
      createTextNode(text) {
        return { textContent: String(text) };
      },
    },
    location: { hash: "", pathname: "/", search: "" },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    // Do not fetch real data or render a browser DOM in these URL behavior tests.
    fetch: () => new Promise(() => {}),
  });
  vm.runInContext(script, context);
  return context;
}

test("dashboard links open local filenames containing URL punctuation", async () => {
  const context = await dashboardContext();
  const category = `link-test-${process.pid}-资料 #100%`;
  const directory = new URL(`../pages/${encodeURIComponent(category)}/`, import.meta.url);
  await mkdir(directory, { recursive: true });
  const server = await serve({ port: 0, token: "synthetic-link-test" });
  try {
    const base = `http://127.0.0.1:${server.address().port}/`;
    for (const filename of ["复盘#1.html", "literal%20name.html", "问答 & notes.html", "查询?.html"]) {
      await writeFile(new URL(encodeURIComponent(filename), directory), `<!DOCTYPE html><title>${filename}</title>`);
      context.inputPath = `pages/${category}/${filename}`;
      const href = vm.runInContext("hrefFor(inputPath)", context);
      const target = new URL(href, base);
      assert.equal(target.hash, "");
      assert.equal(target.search, "");
      const response = await fetch(target);
      assert.equal(response.status, 200, `Must open ${filename}`);
      assert.equal(await response.text(), `<!DOCTYPE html><title>${filename}</title>`);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(directory, { recursive: true, force: true });
  }
});

test("dashboard link encoding preserves explicit URLs and absolute local paths", async () => {
  const context = await dashboardContext();
  for (const url of ["https://example.com/a?q=one#two", "file:///tmp/notes%20one.html"]) {
    context.inputPath = url;
    assert.equal(vm.runInContext("hrefFor(inputPath)", context), url);
  }
  context.inputPath = "/tmp/资料 #100%/literal%20name.html";
  const target = new URL(vm.runInContext("hrefFor(inputPath)", context));
  assert.equal(target.protocol, "file:");
  assert.equal(decodeURIComponent(target.pathname), context.inputPath);
  assert.equal(target.hash, "");
  context.inputPath = "";
  assert.equal(vm.runInContext("hrefFor(inputPath)", context), "#");
});

test("a dashboard opened without its token says where the launcher shows the URL", async () => {
  const context = await dashboardContext();
  const element = (id) => vm.runInContext(`document.getElementById(${JSON.stringify(id)})`, context);
  element("inp").value = "a synthetic idea";
  element("engine").value = "codex";
  await element("go").onclick();
  const message = element("status").textContent;
  assert.match(message, /缺少本次服务的访问令牌/);
  assert.match(message, /forge serve/);
  assert.match(message, /start-dashboard\.command/);
  assert.match(message, /终端/);
});

test("dashboard links reject executable URL schemes, protocol-relative URLs, and control characters", async () => {
  const context = await dashboardContext();
  for (const value of [
    "javascript://example/%0Aalert(1)",
    "JaVaScRiPt://example/%0Aalert(1)",
    "data://text/html,<script>alert(1)</script>",
    "vbscript://example/run",
    "java\nscript://example/run",
    "//evil.example/payload.html",
    "///evil.example/payload.html",
    "  //evil.example/x",
    "  javascript:alert(1)",
  ]) {
    context.inputPath = value;
    assert.equal(vm.runInContext("hrefFor(inputPath)", context), "#", value);
  }
});
