import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile } from "node:fs/promises";

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), "utf8");

test("README keeps the first-run, dashboard token and import instructions", async () => {
  const readme = await read("README.md");
  // profile.local.md is a hard requirement before any generation.
  assert.match(readme, /cp profile\.md profile\.local\.md/);
  // The Dashboard only generates when opened through the printed token URL.
  assert.match(readme, /#forge-token=/);
  assert.match(readme, /X-Forge-Token/);
  assert.match(readme, /start-dashboard\.command[^\n]*terminal/);
  // Import copies by default; --link registers file:// paths the HTTP dashboard cannot open.
  assert.match(readme, /default \(or `--copy`\): copies HTML into `pages\/<category>\/`/);
  assert.match(readme, /`--link`[^\n]*file:\/\//);
});

test("README describes the test script that package.json actually runs", async () => {
  const readme = await read("README.md");
  const { scripts } = JSON.parse(await read("package.json"));
  const row = readme.split("\n").find((line) => line.startsWith("| `npm run test` |"));
  assert.ok(row, "README must document npm run test");
  assert.ok(row.includes(scripts.test), row);
});

test("version 2.0.0 and reproducibility artifacts are aligned across package, SPEC, and Dashboard", async () => {
  const pkg = JSON.parse(await read("package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  const spec = await read("SPEC.md");
  const index = await read("index.html");
  const nvmrc = (await read(".nvmrc")).trim();
  const llms = await read("llms.txt");
  const security = await read("SECURITY.md");
  const funding = await read(".github/FUNDING.yml");

  assert.equal(pkg.version, "2.0.0");
  assert.equal(lock.version, "2.0.0");
  assert.deepEqual(Object.keys(lock.packages), [""]);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(nvmrc, "22");
  assert.match(spec, /v2\.0\.0/);
  assert.match(index, /v2\.0\.0/);
  assert.match(llms, /v2\.0\.0/);
  assert.match(security, /tony@zturnsgo\.com/);
  assert.match(funding, /https:\/\/zturnsgo\.com/);
  await assert.rejects(access(new URL("../docs", import.meta.url)));
});
