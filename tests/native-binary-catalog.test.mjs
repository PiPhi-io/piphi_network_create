import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { planNativeBinaryCatalog, runNativeBinaryCatalog } from "../dist/native-binary-catalog.js";
import { planNativeBinaryBuild, renderBinaryEntry } from "../dist/native-binary-build.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "piphi-binary-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "apps/integrations/example");
  await mkdir(path.join(app, "src/example"), { recursive: true });
  const metadata = { schema_version: 1, packages: [{ id: "example", version: "1.0.0", type: "integration", manifest: "manifest.json" }] };
  const profile = {
    contract: "piphi.native-binary-build.v1", package_id: "example", package_version: "1.0.0",
    language: "python", target: { platform: "windows", architecture: "amd64" },
    entrypoint: "example.app:app", entrypoint_kind: "asgi", source_directory: "src",
    python_version: "3.12", pyinstaller_version: "6.20.0", output_name: "example-unsigned.exe",
    launch_contract: "unqualified-development", data_files: [{ source: "manifest.json", destination: "." }],
  };
  for (const [name, text] of Object.entries({
    "piphi-app.json": JSON.stringify(metadata), "manifest.json": JSON.stringify({ id: "example", version: "1.0.0" }),
    "pyproject.toml": '[project]\nname="example"\nversion="1.0.0"\n',
    "native-build.json": JSON.stringify(profile), "src/example/app.py": "app = None\n",
  })) await writeFile(path.join(app, name), text);
  const item = { id: "example", path: "apps/integrations/example", disposition: "executable-candidate", profile: "native-build.json", reason: "Python HTTP build, not runtime certification." };
  const catalog = { contract: "piphi.native-binary-catalog.v1", packages: [item] };
  await writeFile(path.join(root, "catalog.json"), JSON.stringify(catalog));
  return { root, app, profile, item, catalog, options: { cwd: root, catalog: "catalog.json" } };
}

test("catalog plans every integration/service and includes per-profile source hashes", async (t) => {
  const { root, options } = await fixture(t);
  const before = await readdir(root);
  const plan = planNativeBinaryCatalog(options);
  assert.equal(plan.total, 1);
  assert.equal(plan.executable_candidates, 1);
  assert.equal(plan.qualifies_runtime_or_distribution, false);
  assert.match(plan.packages[0].build_plan.source_files["manifest.json"], /^[0-9a-f]{64}$/);
  assert.deepEqual(await readdir(root), before);
});

test("catalog coverage, identities, dispositions and paths fail closed", async (t) => {
  for (const change of [
    (c) => { c.packages = []; },
    (c) => { c.packages.push(c.packages[0]); },
    (c) => { c.packages[0].id = "not-a-package"; },
    (c) => { c.packages[0].path = "../outside"; },
    (c) => { delete c.packages[0].profile; },
    (c) => { c.packages[0].disposition = "supported"; },
    (c) => { c.packages[0].reason = ""; },
    (c) => { c.packages[0].unexpected = true; },
    (c) => { c.packages[0].disposition = "docker-preferred"; },
  ]) {
    const { root, catalog, options } = await fixture(t);
    change(catalog);
    await writeFile(path.join(root, "catalog.json"), JSON.stringify(catalog));
    assert.throws(() => planNativeBinaryCatalog(options));
  }
});

test("blocked app cannot be converted or quietly omitted; valid deferred reason remains visible", async (t) => {
  const { app, root, catalog, options } = await fixture(t);
  await writeFile(path.join(app, "manifest.json"), JSON.stringify({ id: "example", version: "1.0.0", deployment_review: { recommendation: "implementation-blocked" } }));
  assert.throws(() => planNativeBinaryCatalog(options), /block/);
  Object.assign(catalog.packages[0], { disposition: "implementation-blocked", reason: "Missing provider transport." });
  delete catalog.packages[0].profile;
  await writeFile(path.join(root, "catalog.json"), JSON.stringify(catalog));
  const plan = planNativeBinaryCatalog(options);
  assert.equal(plan.total, 1);
  assert.equal(plan.executable_candidates, 0);
});

test("unprepared candidates are recorded as unsuccessful, never built or executed", async (t) => {
  const { root, options } = await fixture(t);
  const output = await mkdtemp(path.join(os.tmpdir(), "piphi-catalog-parent-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const pythonMap = path.join(root, "python-map.json");
  await writeFile(pythonMap, "{}");
  const result = await runNativeBinaryCatalog({ ...options, output: path.join(output, "build"), pythonMap });
  assert.equal(result.failed, 1);
  const report = JSON.parse(await readFile(result.report, "utf8"));
  assert.match(report.packages[0].status, /unavailable/);
  assert.equal(report.qualifies_runtime_or_distribution, false);
  await assert.rejects(runNativeBinaryCatalog({ ...options, output: path.join(output, "build"), pythonMap }), /already exists/);
});

test("generic ASGI development wrapper is not a Chief contract", async (t) => {
  const { app, profile } = await fixture(t);
  const entry = renderBinaryEntry("example.app:app", "asgi");
  assert.match(entry, /host="127.0.0.1"/);
  assert.ok(entry.indexOf("PIPHI_INTEGRATION_INTERNAL_TOKEN") < entry.indexOf("from example.app import app"));
  assert.ok(entry.indexOf("PIPHI_ALLOW_UNAUTHENTICATED") < entry.indexOf("from example.app import app"));
  assert.match(entry, /os.environ\["PORT"\]/);
  await writeFile(path.join(app, "native-build.json"), JSON.stringify({ ...profile, launch_contract: "chief-pull-only" }));
  assert.throws(() => planNativeBinaryBuild({ cwd: app }), /development-only/);
});
