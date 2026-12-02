import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planNativeBinaryBuild, type BinaryBuildPlan } from "./native-binary-build.js";

type CatalogItem = {
  id: string;
  path: string;
  disposition: "executable-candidate" | "docker-preferred" | "implementation-blocked" | "toolchain-deferred";
  reason: string;
  profile?: string;
};
type CatalogOptions = {
  cwd: string; catalog: string; output?: string; pythonMap?: string;
};
type CatalogPlan = {
  contract: "piphi.native-binary-catalog-plan.v1";
  root: string;
  packages: (CatalogItem & { build_plan?: BinaryBuildPlan })[];
  total: number;
  executable_candidates: number;
  qualifies_runtime_or_distribution: false;
};

function confined(root: string, input: string): string {
  if (!input || path.isAbsolute(input) || input.includes("\\") || input.split("/").includes("..")) {
    throw new Error("Catalog paths must be confined repository-relative paths.");
  }
  const actual = realpathSync(path.join(root, input));
  const relative = path.relative(root, actual);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Catalog path escapes its repository.");
  }
  return actual;
}

function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error("Unknown or malformed catalog fields.");
  }
}

export function planNativeBinaryCatalog(options: CatalogOptions): CatalogPlan {
  const root = realpathSync(path.resolve(options.cwd));
  const catalog = JSON.parse(readFileSync(confined(root, options.catalog), "utf8"));
  keys(catalog, ["contract", "packages"]);
  if (catalog.contract !== "piphi.native-binary-catalog.v1" || !Array.isArray(catalog.packages)) {
    throw new Error("Invalid native binary catalog contract.");
  }
  const discovered = new Map<string, { folder: string; manifest: any }>();
  for (const category of ["integrations", "services"]) {
    const directory = path.join(root, "apps", category);
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Unexpected catalog app directory entry.");
      const folder = confined(root, `apps/${category}/${entry.name}`);
      const metadataPath = path.join(folder, "piphi-app.json");
      if (!existsSync(metadataPath)) throw new Error(`App is missing piphi-app.json: ${entry.name}`);
      const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
      for (const pkg of metadata.packages) {
        if (pkg.type === "widget") continue;
        if (!["integration", "platform_service"].includes(pkg.type) || discovered.has(pkg.id)) throw new Error("Invalid or duplicate catalog package.");
        const manifest = JSON.parse(readFileSync(confined(folder, pkg.manifest), "utf8"));
        if (manifest.id !== pkg.id || manifest.version !== pkg.version) throw new Error("Repository package/manifest identity or version drift.");
        discovered.set(pkg.id, { folder, manifest });
      }
    }
  }
  if (!discovered.size) throw new Error("No integration/service packages found at the selected repository root.");
  const seen = new Set<string>();
  const packages = catalog.packages.map((item: CatalogItem) => {
    keys(item as unknown as Record<string, unknown>, ["id", "path", "disposition", "reason", "profile"]);
    if (typeof item.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(item.id) || seen.has(item.id) || typeof item.reason !== "string" || !item.reason.trim()) {
      throw new Error("Every package needs a unique ID and concrete build disposition reason.");
    }
    seen.add(item.id);
    const source = discovered.get(item.id);
    if (!source || confined(root, item.path) !== source.folder) throw new Error("Catalog identity/path does not match repository metadata.");
    if (source.manifest.id !== item.id) throw new Error("Catalog identity does not match manifest.");
    if (!["executable-candidate", "docker-preferred", "implementation-blocked", "toolchain-deferred"].includes(item.disposition)) {
      throw new Error("Unknown build disposition.");
    }
    if (source.manifest.deployment_review?.recommendation === "implementation-blocked" && item.disposition !== "implementation-blocked") {
      throw new Error("Catalog cannot override an implementation block.");
    }
    if (item.disposition !== "executable-candidate") {
      if (item.profile !== undefined) throw new Error("Deferred/non-executable items must not carry an executable profile.");
      return item;
    }
    if (typeof item.profile !== "string") throw new Error("Executable candidates require an explicit profile.");
    const build = planNativeBinaryBuild({ cwd: source.folder, config: item.profile });
    if (build.profile.package_id !== item.id) throw new Error("Profile selects another package.");
    return { ...item, build_plan: build };
  });
  if (seen.size !== discovered.size || [...discovered.keys()].some((id) => !seen.has(id))) {
    throw new Error("Catalog must cover every integration and service exactly once.");
  }
  return {
    contract: "piphi.native-binary-catalog-plan.v1", root, packages,
    total: packages.length, executable_candidates: packages.filter((item: CatalogItem) => item.disposition === "executable-candidate").length,
    qualifies_runtime_or_distribution: false,
  };
}

export async function runNativeBinaryCatalog(options: CatalogOptions): Promise<{ failed: number; report: string }> {
  const plan = planNativeBinaryCatalog(options);
  if (!options.output || !options.pythonMap) throw new Error("Catalog --run requires --output and --python-map.");
  const interpreters = JSON.parse(readFileSync(path.resolve(options.pythonMap), "utf8"));
  if (!interpreters || typeof interpreters !== "object" || Array.isArray(interpreters)) throw new Error("Python map must map package IDs to absolute interpreter paths.");
  for (const [id, interpreter] of Object.entries(interpreters)) {
    if (!plan.packages.some((item) => item.id === id && item.build_plan) || typeof interpreter !== "string" || !path.isAbsolute(interpreter)) {
      throw new Error("Python map contains an unknown package or non-absolute interpreter.");
    }
  }
  const output = path.resolve(options.output);
  if (existsSync(output)) throw new Error("Catalog output already exists; use a fresh directory.");
  await mkdir(path.dirname(output), { recursive: true });
  const relative = path.relative(plan.root, path.join(realpathSync(path.dirname(output)), path.basename(output)));
  if (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) throw new Error("Catalog output must be outside the repository.");
  await mkdir(output);
  await writeFile(path.join(output, "catalog-plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  const results: Record<string, unknown>[] = new Array(plan.packages.length);
  const checkpoint = (id: string, result: Record<string, unknown>) => writeFile(
    path.join(output, `${id}.result.json`), `${JSON.stringify(result, null, 2)}\n`,
  );
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < plan.packages.length) {
      const index = cursor++;
      const item = plan.packages[index]!;
      const result: Record<string, unknown> = { id: item.id, disposition: item.disposition, reason: item.reason };
      results[index] = result;
      if (!item.build_plan) { result.status = "not-an-executable-build"; await checkpoint(item.id, result); continue; }
      if (!item.build_plan.buildable_on_host) { result.status = "target-host-unavailable"; await checkpoint(item.id, result); continue; }
      if (!interpreters[item.id]) { result.status = "prepared-environment-unavailable"; await checkpoint(item.id, result); continue; }
      const log = createWriteStream(path.join(output, `${item.id}.log`), { flags: "wx" });
      const exit = await new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, [
          fileURLToPath(new URL("./index.js", import.meta.url)), "binary-build", "--run",
          "-C", item.build_plan!.app_root, "--config", item.profile!,
          "--python", interpreters[item.id], "--output", path.join(output, item.id),
        ], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
        child.on("error", () => resolve(null));
        child.on("close", (code) => resolve(code));
      });
      await new Promise<void>((resolve) => log.end(resolve));
      result.status = exit === 0 ? "built-unsigned-unqualified" : "build-failed";
      result.exit_code = exit;
      result.log = `${item.id}.log`;
      if (exit === 0) {
        const evidencePath = path.join(output, item.id, "build-info.json");
        result.evidence = `${item.id}/build-info.json`;
        result.binary_sha256 = JSON.parse(readFileSync(evidencePath, "utf8")).binary_sha256;
      }
      // Checkpoint each result. A later interruption does not erase earlier failures.
      await checkpoint(item.id, result);
    }
  };
  // Bounded parallelism; each package uses its own prepared environment and output.
  await Promise.all([worker(), worker()]);
  const failed = results.filter((item) => !["not-an-executable-build", "built-unsigned-unqualified"].includes(String(item.status))).length;
  const report = path.join(output, "catalog-results.json");
  await writeFile(report, `${JSON.stringify({
    contract: "piphi.native-binary-catalog-results.v1", total: plan.total,
    failed, packages: results, qualifies_runtime_or_distribution: false,
  }, null, 2)}\n`);
  return { failed, report };
}
