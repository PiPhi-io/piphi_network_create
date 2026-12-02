import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { planNativeBinaryBuild, runNativeBinaryBuild, renderBinaryEntry } from "../dist/native-binary-build.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "piphi-binary-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src", "example"), { recursive: true });
  const profile = {
    contract: "piphi.native-binary-build.v1", package_id: "example", package_version: "1.0.0",
    language: "python", target: { platform: "windows", architecture: "amd64" },
    entrypoint: "example.native:main", source_directory: "src", python_version: "3.12",
    pyinstaller_version: "6.20.0", output_name: "example-unsigned.exe", launch_contract: "chief-pull-only",
  };
  const files = {
    "native-build.json": JSON.stringify(profile),
    "piphi-app.json": JSON.stringify({ schema_version: 1, packages: [{ id: "example", type: "integration", version: "1.0.0", manifest: "src/manifest.json" }] }),
    "src/manifest.json": JSON.stringify({ id: "example", version: "1.0.0" }),
    "pyproject.toml": '[project]\nname = "example"\nversion = "1.0.0"\n',
    "src/example/native.py": "def main():\n    pass\n",
    "src/example/__init__.py": "",
    "src/example/data.json": '{"fixture":true}',
  };
  for (const [name, contents] of Object.entries(files)) await writeFile(path.join(root, name), contents);
  return { root, profile, files };
}

test("plan hashes inputs without changing project files", async (t) => {
  const { root, files } = await fixture(t);
  const plan = planNativeBinaryBuild({ cwd: root });
  assert.equal(plan.unsigned_development_only, true);
  assert.equal(plan.qualifies_runtime_or_distribution, false);
  assert.match(plan.source_files["src/example/data.json"], /^[0-9a-f]{64}$/);
  assert.equal(plan.profile.entrypoint, "example.native:main");
  assert.equal((await readdir(root)).length, 4);
  for (const [name, contents] of Object.entries(files)) assert.equal(await readFile(path.join(root, name), "utf8"), contents);
  await writeFile(path.join(root, "src/example/data.json"), "{}");
  assert.notEqual(planNativeBinaryBuild({ cwd: root }).source_files["src/example/data.json"], plan.source_files["src/example/data.json"]);
});

test("schema and path inputs fail closed", async (t) => {
  for (const mutation of [
    { entrypoint: "os:system('unsafe')" }, { source_directory: "../outside" },
    { source_directory: "src\\example" }, { package_version: "9.0.0" },
    { package_id: "different" }, { output_name: "../other.exe" },
    { output_name: "other.bin" }, { unexpected: true },
    { data_files: [{ source: "pyproject.toml", destination: "../outside" }] },
    { data_files: [{ source: "../outside", destination: "example" }] },
    { entrypoint: "example.missing:main" },
  ]) {
    await t.test(JSON.stringify(mutation), async (t) => {
      const { root, profile } = await fixture(t);
      await writeFile(path.join(root, "native-build.json"), JSON.stringify({ ...profile, ...mutation }));
      assert.throws(() => planNativeBinaryBuild({ cwd: root }));
    });
  }
});

test("quarantine and blocked implementations are not executable candidates", async (t) => {
  for (const extra of [{ installable: false }, { deployment_review: { recommendation: "implementation-blocked" } }]) {
    const { root } = await fixture(t);
    await writeFile(path.join(root, "src/manifest.json"), JSON.stringify({ id: "example", version: "1.0.0", ...extra }));
    assert.throws(() => planNativeBinaryBuild({ cwd: root }), /blocked|quarantined/);
  }
});

test("run requires prepared interpreter, fresh external output and matching host", async (t) => {
  const { root } = await fixture(t);
  await assert.rejects(runNativeBinaryBuild({ cwd: root }), /Cross-building|--python/);
  await assert.rejects(runNativeBinaryBuild({ cwd: root, python: process.execPath, output: root }), /Cross-building|outside/);
  await assert.rejects(runNativeBinaryBuild({ cwd: root, python: process.execPath, output: path.dirname(root) }), /Cross-building|already exists/);
});

test("entry invokes the explicit native callable only under the main guard", () => {
  const entry = renderBinaryEntry("example.native:main");
  assert.ok(entry.indexOf('if __name__ == "__main__"') < entry.indexOf("from example.native import main"));
  assert.ok(entry.indexOf("freeze_support()") < entry.indexOf("from example.native import main"));
  assert.throws(() => renderBinaryEntry("os:system('unsafe')"));
});

test("CLI plan is read-only and bare generation refuses a reviewed profile", async (t) => {
  const { root, files } = await fixture(t);
  const cli = new URL("../dist/index.js", import.meta.url);
  const invoke = (...args) => spawnSync(process.execPath, [
    fileURLToPath(cli), "binary-build", "-C", root, ...args,
  ], { encoding: "utf8" });
  const plan = invoke("--plan");
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(JSON.parse(plan.stdout).profile.package_id, "example");
  const bare = invoke();
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /reviewed build profile/);
  const contradictory = invoke("--plan", "--run");
  assert.notEqual(contradictory.status, 0);
  const withoutMode = invoke("--output", root);
  assert.notEqual(withoutMode.status, 0);
  assert.equal((await readdir(root)).length, 4);
  for (const [name, contents] of Object.entries(files)) assert.equal(await readFile(path.join(root, name), "utf8"), contents);
});
