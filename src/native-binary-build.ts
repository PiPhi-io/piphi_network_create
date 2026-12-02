import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";

type Profile = {
  contract: "piphi.native-binary-build.v1";
  package_id: string;
  package_version: string;
  language: "python";
  target: { platform: "windows" | "linux" | "macos"; architecture: "amd64" | "arm64" };
  entrypoint: string;
  source_directory: string;
  python_version: string;
  pyinstaller_version: string;
  output_name: string;
  launch_contract: "chief-pull-only" | "unqualified-development";
  entrypoint_kind?: "callable" | "asgi";
  data_files?: { source: string; destination: string }[];
  collect_all?: string[];
  collect_submodules?: string[];
};

export type BinaryBuildPlan = {
  contract: "piphi.native-binary-build-plan.v1";
  profile: Profile;
  app_root: string;
  profile_path: string;
  manifest_path: string;
  source_files: Record<string, string>;
  buildable_on_host: boolean;
  unsigned_development_only: true;
  qualifies_runtime_or_distribution: false;
};

export type BinaryBuildOptions = { cwd: string; config?: string; output?: string; python?: string };

const schema = JSON.parse(readFileSync(new URL("../contracts/native-binary-build.v1.schema.json", import.meta.url), "utf8"));
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a metadata object.");
  return value as Record<string, any>;
}

function contained(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes("\\") || relative.split("/").includes("..")) {
    throw new Error("Build inputs must use confined project-relative paths.");
  }
  const resolved = path.resolve(root, relative);
  const actual = realpathSync(resolved);
  const remainder = path.relative(root, actual);
  if (remainder === ".." || remainder.startsWith(`..${path.sep}`) || path.isAbsolute(remainder) || lstatSync(resolved).isSymbolicLink()) {
    throw new Error("Build input escapes the project or is a symlink.");
  }
  return actual;
}

function hash(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function hostTarget(): { platform: string; architecture: string } {
  return {
    platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform,
    architecture: process.arch === "x64" ? "amd64" : process.arch,
  };
}

export function planNativeBinaryBuild(options: BinaryBuildOptions): BinaryBuildPlan {
  const root = realpathSync(path.resolve(options.cwd));
  const config = contained(root, options.config ?? "native-build.json");
  const raw = JSON.parse(readFileSync(config, "utf8"));
  if (!validate(raw)) throw new Error("Invalid native-build.json profile; check the native-binary-build.v1 schema.");
  const profile = raw as Profile;
  if (profile.entrypoint_kind === "asgi" && profile.launch_contract !== "unqualified-development") {
    throw new Error("Generic ASGI wrapping is development-only, not a Chief launch contract.");
  }
  const metadataPath = contained(root, "piphi-app.json");
  const metadata = object(JSON.parse(readFileSync(metadataPath, "utf8")));
  if (metadata.schema_version !== 1 || !Array.isArray(metadata.packages)) throw new Error("Invalid piphi-app.json.");
  const matches = metadata.packages.filter((item: unknown) => object(item).id === profile.package_id);
  if (matches.length !== 1) throw new Error("Build profile must match exactly one declared package ID.");
  const declared = object(matches[0]);
  if (!["integration", "platform_service"].includes(declared.type) || declared.version !== profile.package_version) {
    throw new Error("Build profile kind/version does not match piphi-app.json.");
  }
  const manifestPath = contained(root, String(declared.manifest));
  const manifest = object(JSON.parse(readFileSync(manifestPath, "utf8")));
  if (manifest.id !== profile.package_id || manifest.version !== profile.package_version) {
    throw new Error("Build profile identity/version does not match the manifest.");
  }
  if (manifest.deployment_review?.recommendation === "implementation-blocked" || manifest.installable === false) {
    throw new Error("Implementation-blocked or quarantined packages cannot be built through this workflow.");
  }
  const source = contained(root, profile.source_directory);
  if (!lstatSync(source).isDirectory()) throw new Error("source_directory must be a directory.");
  const [module] = profile.entrypoint.split(":");
  const entryFile = contained(root, `${profile.source_directory}/${module.replaceAll(".", "/")}.py`);
  if (!lstatSync(entryFile).isFile()) throw new Error("Entrypoint module must be an explicit source file.");
  const suffix = profile.target.platform === "windows" ? ".exe" : ".bin";
  if (!profile.output_name.endsWith(suffix)) throw new Error(`Output name must end in ${suffix}.`);
  const inputs = new Set([config, metadataPath, manifestPath, contained(root, "pyproject.toml")]);
  for (const data of profile.data_files ?? []) {
    const file = contained(root, data.source);
    if (!lstatSync(file).isFile()) throw new Error("data_files sources must be regular files.");
    inputs.add(file);
  }
  const visit = (directory: string): void => {
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      if (child.name === "__pycache__" || child.name.endsWith(".pyc")) continue;
      const next = contained(root, path.relative(root, path.join(directory, child.name)).split(path.sep).join("/"));
      if (child.isSymbolicLink()) throw new Error("Symlink source inputs are not supported.");
      if (child.isDirectory()) visit(next);
      else if (child.isFile()) inputs.add(next);
    }
  };
  visit(source);
  const sourceFiles = Object.fromEntries([...inputs].sort().map((file) => [
    path.relative(root, file).split(path.sep).join("/"), hash(file),
  ]));
  const host = hostTarget();
  return {
    contract: "piphi.native-binary-build-plan.v1", profile, app_root: root,
    profile_path: path.relative(root, config).split(path.sep).join("/"),
    manifest_path: path.relative(root, manifestPath).split(path.sep).join("/"),
    source_files: sourceFiles,
    buildable_on_host: host.platform === profile.target.platform && host.architecture === profile.target.architecture,
    unsigned_development_only: true, qualifies_runtime_or_distribution: false,
  };
}

export function renderBinaryEntry(entrypoint: string, kind: "callable" | "asgi" = "callable"): string {
  if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*:[A-Za-z_]\w*$/.test(entrypoint)) throw new Error("Invalid Python entrypoint.");
  const [module, callable] = entrypoint.split(":");
  if (kind === "asgi") {
    return `from multiprocessing import freeze_support\nimport os\n\nif __name__ == "__main__":\n    freeze_support()\n    # Development packaging only; not a qualified Chief/native runtime.\n    if not os.environ.get("PIPHI_INTEGRATION_INTERNAL_TOKEN", "").strip():\n        raise SystemExit("PIPHI_INTEGRATION_INTERNAL_TOKEN is required")\n    if os.environ.get("PIPHI_ALLOW_UNAUTHENTICATED", "").lower() == "true":\n        raise SystemExit("Unauthenticated execution is not supported")\n    port = int(os.environ["PORT"])\n    if not 1 <= port <= 65535:\n        raise SystemExit("PORT must be between 1 and 65535")\n    import uvicorn\n    from ${module} import ${callable}\n    uvicorn.run(${callable}, host="127.0.0.1", port=port, loop="asyncio", http="h11")\n`;
  }
  return `from multiprocessing import freeze_support\n\nif __name__ == "__main__":\n    freeze_support()\n    from ${module} import ${callable}\n    ${callable}()\n`;
}

function buildEnvironment(output: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ["SYSTEMROOT", "WINDIR", "PATH", "COMSPEC"]) {
    const entry = Object.entries(process.env).find(([key]) => key.toUpperCase() === name);
    if (entry) environment[entry[0]] = entry[1];
  }
  Object.assign(environment, {
    USERPROFILE: path.join(output, ".environment", "home"),
    HOME: path.join(output, ".environment", "home"),
    LOCALAPPDATA: path.join(output, ".environment", "local"),
    APPDATA: path.join(output, ".environment", "roaming"),
    TEMP: path.join(output, ".environment", "tmp"),
    TMP: path.join(output, ".environment", "tmp"),
    PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1",
  });
  return environment;
}

export async function runNativeBinaryBuild(options: BinaryBuildOptions): Promise<string> {
  const plan = planNativeBinaryBuild(options);
  if (!plan.buildable_on_host) throw new Error("Cross-building is not supported; build on the declared target OS/architecture.");
  if (!options.python || !path.isAbsolute(options.python) || !lstatSync(options.python).isFile()) {
    throw new Error("--run requires an explicit absolute --python executable from a prepared build environment.");
  }
  if (!options.output) throw new Error("--run requires an explicit fresh --output directory.");
  const output = path.resolve(options.output);
  const relative = path.relative(plan.app_root, output);
  if (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) {
    throw new Error("Use a private output directory outside the source project.");
  }
  if (existsSync(output)) throw new Error("Output already exists; choose a fresh directory. No files were removed.");
  await mkdir(path.dirname(output), { recursive: true });
  const actualOutput = path.join(realpathSync(path.dirname(output)), path.basename(output));
  const actualRelative = path.relative(plan.app_root, actualOutput);
  if (!actualRelative.startsWith(`..${path.sep}`) && actualRelative !== ".." && !path.isAbsolute(actualRelative)) {
    throw new Error("Output parent resolves inside the source project.");
  }
  await mkdir(output); // Exclusive allocation; never clean or overwrite an existing build.
  const environment = buildEnvironment(output);
  for (const folder of [environment.HOME!, environment.LOCALAPPDATA!, environment.APPDATA!, environment.TEMP!]) {
    await mkdir(folder, { recursive: true });
  }
  await writeFile(path.join(output, "binary_entry.py"), renderBinaryEntry(plan.profile.entrypoint, plan.profile.entrypoint_kind), "utf8");
  await writeFile(path.join(output, "build-plan.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  await writeFile(path.join(output, "build_worker.py"), pythonBuildWorker, "utf8");
  const result = spawnSync(options.python, [path.join(output, "build_worker.py"), path.join(output, "build-plan.json")], {
    cwd: output, env: environment, stdio: "inherit", shell: false,
  });
  if (result.error || result.status !== 0) throw new Error("Executable build failed; private build files were retained. No source files were modified.");
  const binary = path.join(output, plan.profile.output_name);
  if (!existsSync(binary)) throw new Error("Builder did not produce the declared executable.");
  const after = planNativeBinaryBuild(options);
  if (JSON.stringify(after.source_files) !== JSON.stringify(plan.source_files)) {
    throw new Error("Source inputs changed during the build; do not qualify this artifact.");
  }
  await writeFile(path.join(output, "build-info.json"), `${JSON.stringify({
    contract: "piphi.native-binary-build-evidence.v1",
    package_id: plan.profile.package_id, package_version: plan.profile.package_version,
    target: plan.profile.target, entrypoint: plan.profile.entrypoint,
    launch_contract: plan.profile.launch_contract,
    unsigned_development_only: true, qualifies_runtime_or_distribution: false,
    binary_sha256: hash(binary), source_files: plan.source_files,
    cli_builder_sha256: hash(fileURLToPath(import.meta.url)),
    release_locked_or_complete_sbom: false,
  }, null, 2)}\n`, "utf8");
  return binary;
}

const pythonBuildWorker = `import hashlib
import importlib.metadata
import importlib.util
import json
from pathlib import Path
import platform
import subprocess
import sys

plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
profile = plan["profile"]
root = Path(plan["app_root"])
output = Path(sys.argv[1]).parent
host_os = {"Windows": "windows", "Darwin": "macos", "Linux": "linux"}.get(platform.system())
host_arch = {"AMD64": "amd64", "x86_64": "amd64", "arm64": "arm64", "aarch64": "arm64"}.get(platform.machine())
if host_os != profile["target"]["platform"] or host_arch != profile["target"]["architecture"]:
    raise SystemExit("Python interpreter target differs from the declared build target")
if f"{sys.version_info.major}.{sys.version_info.minor}" != profile["python_version"]:
    raise SystemExit("Python version differs from the pinned profile")
if importlib.metadata.version("pyinstaller") != profile["pyinstaller_version"]:
    raise SystemExit("PyInstaller version differs from the pinned profile")
for module in profile.get("collect_all", []) + profile.get("collect_submodules", []):
    if importlib.util.find_spec(module) is None:
        raise SystemExit("Required collection module is missing from the prepared environment: " + module)
for name, digest in plan["source_files"].items():
    if hashlib.sha256((root / name).read_bytes()).hexdigest() != digest:
        raise SystemExit("Source inputs changed before the build")
name = profile["output_name"].removesuffix(".exe").removesuffix(".bin")
command = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile",
    "--name", name, "--paths", str(root / profile["source_directory"]),
    "--distpath", str(output), "--workpath", str(output / ".work"),
    "--specpath", str(output / ".work")]
for module in profile.get("collect_all", []):
    command.extend(["--collect-all", module])
for module in profile.get("collect_submodules", []):
    command.extend(["--collect-submodules", module])
for data in profile.get("data_files", []):
    command.extend(["--add-data", str(root / data["source"]) + ":" + data["destination"]])
command.append(str(output / "binary_entry.py"))
subprocess.run(command, cwd=output, check=True)
binary = output / (name + (".exe" if host_os == "windows" else ""))
expected = output / profile["output_name"]
if binary != expected:
    binary.rename(expected)
dependencies = sorted(
    [{"name": dist.metadata["Name"], "version": dist.version} for dist in importlib.metadata.distributions()],
    key=lambda item: item["name"].lower())
(output / "build-environment.json").write_text(json.dumps({
    "python": sys.version, "pyinstaller": profile["pyinstaller_version"],
    "dependencies": dependencies, "release_locked_or_complete_sbom": False,
}, indent=2), encoding="utf-8")
`;
