import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

type JsonObject = Record<string, unknown>;

export type MonorepoPackageContract = {
  packageRoot: string;
  repositoryRoot: string;
  repositoryManifestPath: string;
  ref: string;
};

export type MonorepoContractResolution = {
  declared: boolean;
  contract?: MonorepoPackageContract;
  errors: string[];
};

const releaseTagTemplate = "apps/{package_id}/v{version}";

export function resolveMonorepoPackageContract(
  packageRoot: string,
  manifestPath: string,
  manifestId: string,
  manifestVersion: string,
): MonorepoContractResolution {
  const metadataPath = path.join(packageRoot, "piphi-app.json");
  if (!existsSync(metadataPath)) return { declared: false, errors: [] };

  const errors: string[] = [];
  let metadata: JsonObject;
  try {
    metadata = object(JSON.parse(readFileSync(metadataPath, "utf8")));
  } catch (error) {
    return {
      declared: true,
      errors: [`piphi-app.json could not be parsed: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (metadata.schema_version !== 1) errors.push("piphi-app.json schema_version must be 1.");
  const relativeManifest = path.relative(packageRoot, manifestPath).replaceAll(path.sep, "/");
  const packages = Array.isArray(metadata.packages) ? metadata.packages.map(object) : [];
  const packageEntry = packages.find((entry) => text(entry.id) === manifestId && text(entry.manifest) === relativeManifest);
  if (!packageEntry) {
    errors.push(`piphi-app.json must declare package ${manifestId} with manifest ${relativeManifest}.`);
  } else {
    if (text(packageEntry.version) !== manifestVersion) {
      errors.push(`piphi-app.json package ${manifestId} version ${text(packageEntry.version) || "(missing)"} must match manifest version ${manifestVersion}.`);
    }
    if (text(object(packageEntry.release).tag) !== releaseTagTemplate) {
      errors.push(`piphi-app.json package ${manifestId} must use release tag ${releaseTagTemplate}.`);
    }
  }

  const ci = object(metadata.ci);
  if (ci.enforcement !== "full") errors.push("piphi-app.json ci.enforcement must be full for centralized releases.");

  const repositoryRoot = findCentralReleaseRoot(packageRoot);
  if (!repositoryRoot) {
    errors.push("piphi-app.json requires an ancestor .github/workflows/release-app.yml centralized release workflow.");
  }
  if (errors.length || !repositoryRoot || !packageEntry) return { declared: true, errors };

  return {
    declared: true,
    errors: [],
    contract: {
      packageRoot,
      repositoryRoot,
      repositoryManifestPath: path.relative(repositoryRoot, manifestPath).replaceAll(path.sep, "/"),
      ref: releaseTagTemplate
        .replace("{package_id}", manifestId)
        .replace("{version}", manifestVersion),
    },
  };
}

function findCentralReleaseRoot(start: string): string | null {
  let current = path.resolve(start);
  while (true) {
    if (existsSync(path.join(current, ".github", "workflows", "release-app.yml"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
