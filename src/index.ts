#!/usr/bin/env node

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import {
  doctorHasFailures,
  formatDoctorReport,
  runDoctor,
} from "@piphi-network/integration-doctor";
import { Command } from "commander";

import { runCreate } from "./generator.js";
import { planNativeBinaryBuild, runNativeBinaryBuild } from "./native-binary-build.js";
import { planNativeBinaryCatalog, runNativeBinaryCatalog } from "./native-binary-catalog.js";
import {
  addCapability,
  addAuth,
  addBinaryBuild,
  addCommand,
  addDiscovery,
  addPoller,
  addReleaseWorkflow,
  addRoute,
  addTelemetry,
  addWebhook,
  setOnboardingMode,
  doctorProject,
  fixProject,
  hasErrors,
  inspectProject,
  printFindings,
  printInspection,
  publishCheckProject,
  upgradeProject,
  validateProject,
} from "./project-tools.js";
import { validateTemplatePack } from "./template-packs.js";
import {
  buildNativeConformanceReport,
  formatNativeConformanceReport,
  initializeNativeBundleConfig,
  mergeNativeArtifactSets,
  packageNativeBundle,
  publishNativeArtifactSet,
  validateNativeArtifactSet,
} from "./native-bundles.js";
import {
  prepareRegistryProposal,
  readAndVerifyRegistryProposal,
  submitRegistryProposal,
  type RegistryKind,
} from "./registry-tools.js";
import {
  buildWidgetProject,
  createWidgetProject,
  devWidgetProject,
  linkWidgetProject,
  packWidgetProject,
  validateWidgetProject,
  verifyWidgetLink,
} from "./widget-tools.js";

const VERSION = "0.6.1";
const subcommands = new Set([
  "create",
  "validate",
  "inspect",
  "publish-check",
  "template",
  "doctor",
  "add-command",
  "add-capability",
  "add-route",
  "add-webhook",
  "add-poller",
  "add-auth",
  "add-discovery",
  "set-onboarding",
  "add-telemetry",
  "release-workflow",
  "binary-build",
  "upgrade",
  "widget",
  "registry",
  "native",
]);

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv.length === 0 || shouldUseCreateCompatibility(argv)) {
    await runCreate(argv);
    return;
  }

  if (argv[0] === "create") {
    await runCreate(argv.slice(1));
    return;
  }

  const program = new Command();
  program
    .name("piphi")
    .description("Create, validate, and maintain PiPhi runtime integrations and sidecars.")
    .version(VERSION, "-v, --version", "print the CLI version");

  const native = program
    .command("native")
    .description("Author, sign, validate, and publish Chief-managed native runtime bundles.");

  native
    .command("init")
    .description("Create native-bundle.json from a generated PiPhi project.")
    .requiredOption("--binary <path>", "native executable produced by binary-build")
    .requiredOption("--identity <identity>", "trusted signing identity")
    .requiredOption("--artifact-base-url <url>", "HTTPS publication base URL")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--platform <platform>", "linux, windows, or macos", parseNativePlatform)
    .option("--architecture <architecture>", "amd64 or arm64", parseNativeArchitecture)
    .option("--force", "replace an existing native-bundle.json")
    .action(async (options: {
      cwd: string;
      binary: string;
      identity: string;
      artifactBaseUrl: string;
      platform?: "linux" | "windows" | "macos";
      architecture?: "amd64" | "arm64";
      force?: boolean;
    }) => {
      const output = await initializeNativeBundleConfig(options);
      console.log(`Created ${output}`);
    });

  native
    .command("package")
    .description("Build, sign, attest, and validate one target-native bundle.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--config <path>", "authoring config", "native-bundle.json")
    .option("--output-dir <path>", "artifact output directory", "dist/native")
    .option("--source-revision <revision>", "40-64 character source revision")
    .action(async (options: {
      cwd: string;
      config: string;
      outputDir: string;
      sourceRevision?: string;
    }) => {
      const output = await packageNativeBundle(options);
      console.log(`Created ${output.manifestPath}`);
    });

  native
    .command("validate <manifest>")
    .description("Validate an artifact set and all referenced local release files.")
    .option("--artifact-dir <path>", "directory containing the release files")
    .action(async (manifest: string, options: { artifactDir?: string }) => {
      const result = await validateNativeArtifactSet({
        manifestPath: manifest,
        artifactDir: options.artifactDir,
      });
      if (result.valid) {
        console.log("Native artifact set is valid.");
      } else {
        for (const error of result.errors) console.error(`ERROR: ${error}`);
        process.exitCode = 1;
      }
    });

  native
    .command("merge")
    .description("Deterministically merge target-native artifact sets for one release.")
    .argument("<manifests...>", "two or more target-native artifact-set manifests")
    .requiredOption("-o, --output <path>", "merged artifact-set manifest")
    .action(async (manifests: string[], options: { output: string }) => {
      const output = await mergeNativeArtifactSets({
        manifestPaths: manifests,
        outputPath: options.output,
      });
      console.log(`Created ${output}`);
    });

  native
    .command("conformance <manifest>")
    .description("Report portable checks without claiming native-host qualification.")
    .option("--artifact-dir <path>", "directory containing the release files")
    .option("-o, --output <path>", "write the JSON report to a file")
    .option("--json", "print the JSON report to stdout")
    .action(async (
      manifest: string,
      options: { artifactDir?: string; output?: string; json?: boolean },
    ) => {
      const report = await buildNativeConformanceReport({
        manifestPath: manifest,
        artifactDir: options.artifactDir,
      });
      const json = `${JSON.stringify(report, null, 2)}\n`;
      if (options.output) await writeFile(options.output, json, "utf8");
      else if (options.json) process.stdout.write(json);
      else process.stdout.write(formatNativeConformanceReport(report));
      if (report.portable.status === "failed") process.exitCode = 1;
    });

  native
    .command("publish <manifest>")
    .description("Validate and upload a complete native artifact set to a GitHub release.")
    .requiredOption("--tag <tag>", "existing GitHub release tag")
    .option("--repo <owner/repository>", "GitHub repository; defaults to the current repository")
    .option("--artifact-dir <path>", "directory containing the release files")
    .action(async (
      manifest: string,
      options: { tag: string; repo?: string; artifactDir?: string },
    ) => {
      await publishNativeArtifactSet({
        manifestPath: manifest,
        tag: options.tag,
        repository: options.repo,
        artifactDir: options.artifactDir,
      });
      console.log(`Published native artifact set to release ${options.tag}.`);
    });

  // Creation is routed to the generator before Commander parses the command,
  // but it must still be registered here so it appears in top-level help.
  program
    .command("create [name]")
    .description("Create a new PiPhi integration or sidecar project.");

  program
    .command("validate")
    .description("Validate a generated PiPhi runtime project.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--fix", "repair common manifest/schema/Docker drift before validating")
    .action(async (options: { cwd: string; fix?: boolean }) => {
      const fixFindings = options.fix ? await fixProject({ cwd: options.cwd }) : [];
      const findings = await validateProject({ cwd: options.cwd });
      printFindings([
        ...fixFindings,
        ...(findings.length > 0 ? findings : [{ level: "info" as const, message: "Project is valid." }]),
      ]);
      if (hasErrors(findings)) {
        process.exitCode = 1;
      }
    });

  program
    .command("inspect")
    .description("Summarize a generated PiPhi runtime project.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (options: { cwd: string }) => {
      const inspection = await inspectProject({ cwd: options.cwd });
      printInspection(inspection);
      if (hasErrors(inspection.findings)) {
        process.exitCode = 1;
      }
    });

  program
    .command("publish-check")
    .description("Run strict release readiness checks for a generated project.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (options: { cwd: string }) => {
      const findings = await publishCheckProject({ cwd: options.cwd });
      printFindings(findings);
      if (hasErrors(findings)) {
        process.exitCode = 1;
      }
    });

  const template = program
    .command("template")
    .description("Validate and inspect local PiPhi scaffold template packs.");

  template
    .command("validate")
    .description("Validate a local template pack directory.")
    .argument("<path>", "template pack directory")
    .action(async (templatePath: string) => {
      const findings = await validateTemplatePack(templatePath);
      printFindings(findings);
      if (hasErrors(findings)) {
        process.exitCode = 1;
      }
    });

  const widget = program
    .command("widget")
    .description("Create, link, validate, and package PiPhi Widget SDK projects.");

  widget
    .command("dev")
    .description("Run the Widget SDK host simulator for a package widget.")
    .option("-C, --cwd <path>", "widget project directory", process.cwd())
    .option("--widget <id>", "widget id when the package contains more than one")
    .option("--port <number>", "loopback server port", parseIntegerOption, 4179)
    .action(async (options: { cwd: string; widget?: string; port: number }) => {
      await devWidgetProject(options.cwd, { port: options.port, widgetId: options.widget });
    });

  widget
    .command("create <name>")
    .description("Create an independently releasable Widget SDK project.")
    .option("-C, --cwd <path>", "parent directory", process.cwd())
    .option("-o, --out-dir <path>", "output directory")
    .option("--publisher <id>", "publisher id", "com.example")
    .option("--integration-id <id>", "owning integration id")
    .action(async (name: string, options: { cwd: string; outDir?: string; publisher: string; integrationId?: string }) => {
      const target = await createWidgetProject(name, {
        cwd: options.cwd,
        outDir: options.outDir,
        publisherId: options.publisher,
        integrationId: options.integrationId,
      });
      console.log(`Created Widget SDK project at ${target}`);
      console.log(`Next: cd ${path.relative(process.cwd(), target) || "."} && npm install && npm test`);
    });

  widget
    .command("link")
    .description("Link a widget package to an integration manifest without coupling repositories.")
    .requiredOption("--integration <path>", "integration directory or manifest.json")
    .option("-C, --cwd <path>", "widget project directory", process.cwd())
    .option("--no-auto-install", "recommend the package without installing it automatically")
    .action(async (options: { cwd: string; integration: string; autoInstall: boolean }) => {
      const result = await linkWidgetProject(options.cwd, options.integration, options.autoInstall);
      console.log(`Linked ${result.registryId} in ${result.manifestPath}`);
    });

  widget
    .command("validate")
    .description("Validate the modern package contract, assets, SDK source, and optional integration link.")
    .option("-C, --cwd <path>", "widget project directory", process.cwd())
    .option("--integration <path>", "also validate the linked integration")
    .action(async (options: { cwd: string; integration?: string }) => {
      const findings = await validateWidgetProject(options);
      printWidgetFindings(findings);
      if (findings.some((finding) => finding.level === "error")) process.exitCode = 1;
    });

  widget
    .command("verify-link")
    .description("Verify that a widget and integration declare the same package relationship.")
    .requiredOption("--integration <path>", "integration directory or manifest.json")
    .option("-C, --cwd <path>", "widget project directory", process.cwd())
    .action(async (options: { cwd: string; integration: string }) => {
      const findings = await verifyWidgetLink(options.cwd, options.integration);
      printWidgetFindings(findings);
      if (findings.some((finding) => finding.level === "error")) process.exitCode = 1;
    });

  widget
    .command("pack")
    .description("Build a deterministic signed widget-package archive and manifest.")
    .option("-C, --cwd <path>", "widget project directory", process.cwd())
    .option("--check", "use an ephemeral signing key and discard outputs")
    .option("--output-dir <path>", "artifact output directory")
    .option("--private-key-env <name>", "base64 PEM signing-key environment variable", "PIPHI_WIDGET_SIGNING_KEY_PEM_BASE64")
    .option("--key-id <id>", "trusted publisher key id", "piphi-release-1")
    .action(async (options: { cwd: string; check?: boolean; outputDir?: string; privateKeyEnv: string; keyId: string }) => {
      await buildWidgetProject(options.cwd);
      const result = await packWidgetProject(options.cwd, options);
      console.log(`digest=${result.digest}`);
      if (!options.check) {
        console.log(`archive=${result.archivePath}`);
        console.log(`manifest=${result.manifestPath}`);
      }
    });

  widget
    .command("publish")
    .description("Produce signed release artifacts and propose a reviewed registry update.")
    .option("-C, --cwd <path>", "widget project directory", process.cwd())
    .option("--output-dir <path>", "artifact output directory")
    .option("--private-key-env <name>", "base64 PEM signing-key environment variable", "PIPHI_WIDGET_SIGNING_KEY_PEM_BASE64")
    .option("--key-id <id>", "trusted publisher key id", "piphi-release-1")
    .option("--repo-url <url>", "canonical source repository URL; inferred from origin when omitted")
    .option("--registry-repo <owner/repo>", "registry repository", "PiPhi-io/piphi-nework-registry")
    .option("--no-registry", "publish artifacts without preparing or submitting a registry proposal")
    .option("--dry-run", "validate, package with an ephemeral key, and preview the registry proposal")
    .action(async (options: { cwd: string; outputDir?: string; privateKeyEnv: string; keyId: string; repoUrl?: string; registryRepo: string; registry: boolean; dryRun?: boolean }) => {
      await buildWidgetProject(options.cwd);
      const result = await packWidgetProject(options.cwd, { ...options, check: Boolean(options.dryRun) });
      console.log(`${options.dryRun ? "Dry-run" : "Signed release"} artifacts are ready.\narchive=${result.archivePath}\nmanifest=${result.manifestPath}\ndigest=${result.digest}`);
      if (options.registry) {
        const prepared = await prepareRegistryProposal({
          cwd: options.cwd,
          kind: "widget",
          repoUrl: options.repoUrl,
          artifactManifest: options.dryRun ? undefined : path.relative(options.cwd, result.manifestPath),
        });
        console.log(`registry_proposal=${prepared.outputPath}`);
        if (!options.dryRun) {
          await submitRegistryProposal(prepared.outputPath, options.registryRepo);
          console.log(`Registry review requested in ${options.registryRepo}.`);
        }
      }
    });

  const registry = program
    .command("registry")
    .description("Prepare, verify, and submit reviewed PiPhi registry proposals.");

  registry
    .command("prepare")
    .description("Generate a draft registry proposal for an integration or widget.")
    .option("-C, --cwd <path>", "integration or widget project directory", process.cwd())
    .option("--kind <kind>", "project kind: integration or widget")
    .option("--repo-url <url>", "canonical source repository URL; inferred from origin when omitted")
    .option("--ref <ref>", "immutable release ref; defaults to v<version>")
    .option("--artifact-manifest <path>", "signed widget manifest used to bind artifact integrity")
    .option("--output <path>", "proposal output path", "dist/registry-proposal.json")
    .action(async (options: { cwd: string; kind?: string; repoUrl?: string; ref?: string; artifactManifest?: string; output: string }) => {
      const kind = parseRegistryKind(options.kind);
      const result = await prepareRegistryProposal({ ...options, kind });
      const registryId = "id" in result.proposal ? result.proposal.id : result.proposal.registry_id;
      console.log(`Prepared ${registryId} registry proposal.\nproposal=${result.outputPath}`);
    });

  registry
    .command("verify <proposal>")
    .description("Validate a generated registry proposal before submission.")
    .action(async (proposal: string) => {
      const findings = await readAndVerifyRegistryProposal(proposal);
      printWidgetFindings(findings);
      if (findings.some((finding) => finding.level === "error")) process.exitCode = 1;
    });

  registry
    .command("submit <proposal>")
    .description("Request a draft registry pull request through the registry workflow.")
    .option("--registry-repo <owner/repo>", "registry repository", "PiPhi-io/piphi-nework-registry")
    .action(async (proposal: string, options: { registryRepo: string }) => {
      await submitRegistryProposal(proposal, options.registryRepo);
      console.log(`Registry review requested in ${options.registryRepo}.`);
    });

  program
    .command("doctor")
    .description("Check a PiPhi project and optionally test its running HTTP contract.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--url <url>", "running integration base URL")
    .option("--manifest <path>", "manifest used by live checks")
    .option("--output <format>", "live report format: text or json", "text")
    .option("--mock-core-port <port>", "start a mock Core callback receiver", parseIntegerOption)
    .option("--telemetry-trigger <path>", "runtime route that emits sample telemetry")
    .option("--event-trigger <path>", "runtime route that emits a sample automation event")
    .action(async (options: {
      cwd: string;
      url?: string;
      manifest?: string;
      output: string;
      mockCorePort?: number;
      telemetryTrigger?: string;
      eventTrigger?: string;
    }) => {
      const findings = await doctorProject({ cwd: options.cwd });
      printFindings(findings);

      let liveFailed = false;
      if (options.url) {
        const defaultManifest = path.join(options.cwd, "manifest.json");
        const manifestPath = options.manifest ?? (existsSync(defaultManifest) ? defaultManifest : undefined);
        const results = await runDoctor({
          baseUrl: options.url,
          ...(manifestPath ? { manifestPath } : {}),
          ...(options.mockCorePort ? { mockCorePort: options.mockCorePort } : {}),
          ...(options.telemetryTrigger ? { telemetryTriggerPath: options.telemetryTrigger } : {}),
          ...(options.eventTrigger ? { eventTriggerPath: options.eventTrigger } : {}),
        });
        console.log("");
        console.log(formatDoctorReport(results, options.output === "json" ? "json" : "text"));
        liveFailed = doctorHasFailures(results);
      }

      if (hasErrors(findings) || liveFailed) {
        process.exitCode = 1;
      }
    });

  program
    .command("add-command")
    .description("Add an action capability and command entry to manifest.json.")
    .argument("<command-id>", "command id, for example refresh_devices")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--description <text>", "command description")
    .action(async (commandId: string, options: { cwd: string; description?: string }) => {
      await addCommand(commandId, { cwd: options.cwd, description: options.description });
      console.log(`Added command '${commandId}' to manifest.json.`);
    });

  program
    .command("add-capability")
    .description("Add a capability entry to manifest.json.")
    .argument("<capability-id>", "capability id, for example humidity_percent")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--kind <kind>", "capability kind", "sensor")
    .option("--unit <unit>", "capability unit")
    .action(async (capabilityId: string, options: { cwd: string; kind?: string; unit?: string }) => {
      await addCapability(capabilityId, {
        cwd: options.cwd,
        kind: options.kind,
        unit: options.unit,
      });
      console.log(`Added capability '${capabilityId}' to manifest.json.`);
    });

  program
    .command("add-route")
    .description("Add or update an api.endpoints entry in manifest.json.")
    .argument("<endpoint-key>", "endpoint key, for example diagnostics")
    .argument("<endpoint-path>", "endpoint path, for example /diagnostics")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (endpointKey: string, endpointPath: string, options: { cwd: string }) => {
      await addRoute(endpointKey, endpointPath, { cwd: options.cwd });
      console.log(`Added endpoint '${endpointKey}' -> '${endpointPath}' to manifest.json.`);
    });

  program
    .command("add-webhook")
    .description("Add webhook receiver manifest metadata and add-on docs.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (options: { cwd: string }) => {
      await addWebhook({ cwd: options.cwd });
      console.log("Added webhook receiver add-on metadata.");
    });

  program
    .command("add-poller")
    .description("Add polling loop manifest metadata and add-on docs.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--interval <seconds>", "default poll interval", parseIntegerOption)
    .action(async (options: { cwd: string; interval?: number }) => {
      await addPoller({ cwd: options.cwd, interval: options.interval });
      console.log("Added polling loop add-on metadata.");
    });

  program
    .command("add-auth")
    .description("Add auth-oriented config fields and add-on docs.")
    .argument("<strategy>", "auth strategy, for example api-key or oauth2")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (strategy: string, options: { cwd: string }) => {
      await addAuth(strategy, { cwd: options.cwd });
      console.log(`Added ${strategy} auth add-on metadata.`);
    });

  program
    .command("add-discovery")
    .description("Set discovery strategy metadata.")
    .argument("<strategy>", "discovery strategy, for example mdns, ssdp, ble, or passive")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (strategy: string, options: { cwd: string }) => {
      await addDiscovery(strategy, { cwd: options.cwd });
      console.log(`Set discovery strategy to '${strategy}'.`);
    });

  program
    .command("set-onboarding")
    .description("Set the homeowner-facing first-use mode.")
    .argument("<mode>", "manual, discovery, account, service, or none")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (mode: string, options: { cwd: string }) => {
      await setOnboardingMode(mode, { cwd: options.cwd });
      console.log(`Set onboarding mode to '${mode}'.`);
    });

  program
    .command("add-telemetry")
    .description("Add one or more telemetry sensor capabilities.")
    .argument("<metric-ids...>", "metric ids, for example temperature_c humidity_percent battery_percent")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (metricIds: string[], options: { cwd: string }) => {
      await addTelemetry(metricIds, { cwd: options.cwd });
      console.log(`Added telemetry metrics: ${metricIds.join(", ")}.`);
    });

  program
    .command("release-workflow")
    .description("Add a publish-oriented GitHub Actions release workflow and release guide.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (options: { cwd: string }) => {
      await addReleaseWorkflow({ cwd: options.cwd });
      console.log("Added release workflow and release guide.");
    });

  program
    .command("binary-build")
    .description("Generate build scripts, or plan/run an explicit existing-app native build profile.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .option("--plan", "inspect native-build.json without writing project or build files")
    .option("--run", "build an unsigned executable from native-build.json without rewriting the app")
    .option("--config <path>", "project-relative native build profile", "native-build.json")
    .option("--output <path>", "fresh private output directory outside the app")
    .option("--python <path>", "absolute Python executable from a prepared build environment")
    .option("--catalog <path>", "repository-relative catalog covering all integrations and services")
    .option("--python-map <path>", "JSON mapping package IDs to prepared Python executables")
    .action(async (options: { cwd: string; plan?: boolean; run?: boolean; config: string; output?: string; python?: string; catalog?: string; pythonMap?: string }) => {
      if (options.plan && options.run) throw new Error("Choose --plan or --run, not both.");
      if (options.catalog) {
        if (options.python || options.config !== "native-build.json") throw new Error("Catalog builds use per-package profiles and --python-map.");
        if (options.plan) console.log(JSON.stringify(planNativeBinaryCatalog({ ...options, catalog: options.catalog }), null, 2));
        else if (options.run) {
          const result = await runNativeBinaryCatalog({ ...options, catalog: options.catalog });
          console.log(`Catalog build report: ${result.report}; unsuccessful candidates: ${result.failed}`);
          if (result.failed) process.exitCode = 1;
        } else throw new Error("--catalog requires --plan or --run.");
        return;
      }
      if (options.pythonMap) throw new Error("--python-map requires --catalog.");
      if (options.plan) {
        console.log(JSON.stringify(planNativeBinaryBuild(options), null, 2));
        return;
      }
      if (options.run) {
        console.log(`Built unsigned development executable: ${await runNativeBinaryBuild(options)}`);
        return;
      }
      if (options.output || options.python || options.config !== "native-build.json") {
        throw new Error("Profile options require --plan or --run; no scaffolding files were written.");
      }
      if (existsSync(path.join(path.resolve(options.cwd), "native-build.json"))) {
        throw new Error("This app has a reviewed build profile; use --plan or --run, not scaffold generation.");
      }
      await addBinaryBuild({ cwd: options.cwd });
      console.log("Added native executable build scripts and workflow.");
    });

  program
    .command("upgrade")
    .description("Apply scaffold metadata/schema migrations.")
    .option("-C, --cwd <path>", "project directory", process.cwd())
    .action(async (options: { cwd: string }) => {
      const findings = await upgradeProject({ cwd: options.cwd });
      printFindings(findings);
    });

  await program.parseAsync(argv, { from: "user" });
}

function parseIntegerOption(value: string): number {
  const next = Number(value);
  if (!Number.isInteger(next) || next < 1) {
    throw new Error(`Expected a positive integer, received "${value}".`);
  }
  return next;
}

function parseNativePlatform(value: string): "linux" | "windows" | "macos" {
  if (value === "linux" || value === "windows" || value === "macos") return value;
  throw new Error(`Expected linux, windows, or macos; received "${value}".`);
}

function parseNativeArchitecture(value: string): "amd64" | "arm64" {
  if (value === "amd64" || value === "arm64") return value;
  throw new Error(`Expected amd64 or arm64; received "${value}".`);
}

function parseRegistryKind(value?: string): RegistryKind | undefined {
  if (value === undefined) return undefined;
  if (value === "integration" || value === "widget") return value;
  throw new Error(`Expected registry kind integration or widget, received "${value}".`);
}

function shouldUseCreateCompatibility(argv: string[]): boolean {
  const first = argv[0];
  if (first === "--help" || first === "-h" || first === "--version" || first === "-v") {
    return false;
  }
  return !subcommands.has(first);
}

function printWidgetFindings(findings: Array<{ level: "error" | "warning" | "info"; message: string }>): void {
  for (const finding of findings) {
    console.log(`${finding.level === "error" ? "✗" : finding.level === "warning" ? "!" : "✓"} ${finding.message}`);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}`);
  process.exitCode = 1;
});
