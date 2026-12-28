import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

const root = path.resolve(import.meta.dir, "..");

async function read(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

// `names.indexOf(missing)` is -1, and -1 is less than every real index, so an
// ordering assertion naming a renamed step keeps passing while verifying
// nothing. Renaming the release smoke step to darwin-arm64 silently defanged
// exactly that check. Resolve indices through here so a missing step fails.
function stepIndex(names: string[], name: string): number {
  const index = names.indexOf(name);
  expect(index, `workflow step not found: ${name}`).toBeGreaterThanOrEqual(0);
  return index;
}

describe("Release Please configuration", () => {
  test("starts from the published package version and exposes only user-facing sections", async () => {
    const config = JSON.parse(await read("release-please-config.json"));
    const manifest = JSON.parse(await read(".release-please-manifest.json"));
    const pkg = JSON.parse(await read("package.json"));
    const component = config.packages["."];

    expect(manifest["."]).toBe(pkg.version);
    expect(manifest["."]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(component["release-type"]).toBe("node");
    expect(component.draft).toBe(true);
    expect(component["force-tag-creation"]).toBe(true);
    expect(component["include-component-in-tag"]).toBe(false);
    expect(component["include-v-in-tag"]).toBe(true);

    const sections = Object.fromEntries(
      component["changelog-sections"].map((entry: { type: string; hidden?: boolean }) => [
        entry.type,
        entry.hidden ?? false,
      ]),
    );
    expect(sections).toMatchObject({
      feat: false,
      fix: false,
      perf: false,
      docs: true,
      refactor: true,
      test: true,
      build: true,
      ci: true,
      chore: true,
    });
  });

  test("bootstraps the changelog through v0.1.1", async () => {
    const changelog = await read("CHANGELOG.md");
    expect(changelog).toContain("compare/v0.1.0...v0.1.1");
    expect(changelog).toContain("releases/tag/v0.1.0");
    expect(changelog).not.toContain("## Unreleased");
  });

  test("hides routine dependency updates and exposes security remediations", async () => {
    const renovate = JSON.parse(await read("renovate.json"));
    const dependencyRule = renovate.packageRules.find(
      (rule: { matchPackageNames?: string[] }) => rule.matchPackageNames?.includes("*"),
    );

    expect(renovate.semanticCommitType).toBe("chore");
    expect(renovate.semanticCommitScope).toBe("deps");
    expect(dependencyRule).toMatchObject({
      semanticCommitType: "chore",
      semanticCommitScope: "deps",
    });
    expect(renovate.osvVulnerabilityAlerts).toBe(true);
    expect(renovate.vulnerabilityAlerts).toMatchObject({
      enabled: true,
      semanticCommitType: "fix",
      semanticCommitScope: "deps",
    });
  });

  test("runs the pinned action on main with the dedicated token", async () => {
    const workflow = parseYaml(await read(".github/workflows/release-please.yml"));
    const step = workflow.jobs["release-please"].steps[0];

    expect(workflow.on.push.branches).toContain("main");
    expect(step.uses).toMatch(/^googleapis\/release-please-action@[0-9a-f]{40}$/);
    expect(step.with.token).toBe("${{ secrets.RELEASE_PLEASE_TOKEN }}");
    expect(step.with["config-file"]).toBe("release-please-config.json");
    expect(step.with["manifest-file"]).toBe(".release-please-manifest.json");
  });
});

describe("artifact publication workflow", () => {
  test("guards the tag and publishes only after smoke, attestation, and upload", async () => {
    const workflow = parseYaml(await read(".github/workflows/release.yml"));
    const steps = workflow.jobs.release.steps as Array<{ name: string; run?: string }>;
    const names = steps.map(step => step.name);
    const tagGuard = steps.find(step => step.name === "Verify tag matches package.json version")!;
    const releaseProbe = steps.find(step => step.name === "Verify GitHub Release exists")!;
    const upload = steps.find(step => step.name === "Upload release assets")!;
    const publish = workflow.jobs.publish.steps.find(
      (step: { name: string }) => step.name === "Publish GitHub Release",
    )!;

    expect(workflow.on.push.tags).toContain("v*");
    expect(tagGuard.run).toContain('expected="v$(jq -r .version package.json)"');
    expect(releaseProbe.run).toContain("gh release view");
    expect(upload.run).toContain("gh release upload");
    expect(upload.run).toContain("--clobber");
    expect(stepIndex(names, "Smoke-test the darwin-arm64 binary")).toBeLessThan(
      stepIndex(names, "Upload release assets"),
    );
    expect(stepIndex(names, "Attest build provenance")).toBeLessThan(
      stepIndex(names, "Upload release assets"),
    );

    // Publication is its own job downstream of both asset producers, so the
    // draft never goes public before the desktop apps had their chance.
    expect(publish.run).toContain("--draft=false");
    expect(workflow.jobs.publish.needs).toEqual(["release", "desktop-macos"]);
    expect(workflow.jobs["update-tap"].needs).toBe("publish");
    expect(workflow.jobs["update-tap"].permissions.contents).toBe("read");
  });

  test("desktop job gates release attachment on signing and never ships unsigned apps", async () => {
    const workflow = parseYaml(await read(".github/workflows/release.yml"));
    const desktop = workflow.jobs["desktop-macos"];
    const steps = desktop.steps as Array<{ name: string; run?: string; if?: string }>;

    expect(desktop.needs).toBe("release");
    const signedSteps = steps.filter(step => step.if === "steps.gate.outputs.signing == 'true'");
    const unsignedSteps = steps.filter(step => step.if === "steps.gate.outputs.signing == 'false'");

    // The gate must see every secret the signed path needs — a partial set
    // (e.g. rotated notary key) has to fall back to the unsigned path.
    const gate = steps.find(step => (step as { id?: string }).id === "gate")! as { env?: Record<string, string> };
    for (const secret of ["MACOS_CERT_P12", "MACOS_CERT_PASSWORD", "NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER"]) {
      expect(Object.values(gate.env ?? {})).toContain(`\${{ secrets.${secret} }}`);
    }

    // Everything that touches the GitHub release or notarization is behind
    // the signing gate; the unsigned path only produces workflow artifacts.
    for (const step of steps) {
      const touchesRelease = step.run?.includes("gh release upload") ?? false;
      if (touchesRelease) {
        expect(step.if).toBe("steps.gate.outputs.signing == 'true'");
      }
    }
    // The notarize/staple shell lives in the composite action shared with
    // the edge workflow; the gated step must call it, and the
    // action itself must still notarize and staple.
    expect(
      signedSteps.some(step => (step as { uses?: string }).uses === "./.github/actions/sign-notarize-app"),
    ).toBe(true);
    const action = parseYaml(await read(".github/actions/sign-notarize-app/action.yml"));
    const actionShell = (action.runs.steps as Array<{ run?: string }>).map(step => step.run ?? "").join("\n");
    expect(actionShell).toContain("notarytool submit");
    expect(actionShell).toContain("stapler staple");
    expect(unsignedSteps.some(step => step.name === "Upload unsigned apps as workflow artifacts")).toBe(true);
    expect(unsignedSteps.every(step => !(step.run ?? "").includes("gh release upload"))).toBe(true);
  });

  test("edge workflow builds the newest main on every merge, one run at a time", async () => {
    const workflow = parseYaml(await read(".github/workflows/edge.yml"));

    // Merges publish; the nightly run stays as the retry for a merge run that
    // got no macOS runner or failed partway.
    expect(workflow.on.push).toEqual({ branches: ["main"] });
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on).toHaveProperty("workflow_dispatch");

    // Cancelling a run mid-publish would leave the rolling release with mixed
    // assets. A waiting run is replaced by a newer one, so each run must build
    // main itself, not the commit that triggered it.
    expect(workflow.concurrency).toEqual({ group: "edge", "cancel-in-progress": false });
    const checkout = (workflow.jobs.build.steps as Array<{ uses?: string; with?: { ref?: string } }>)
      .find(step => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toBe("main");
  });

  test("edge workflow fails without secrets, orders versions by timestamp, and gates the tap on publishing", async () => {
    const workflow = parseYaml(await read(".github/workflows/edge.yml"));
    const steps = workflow.jobs.build.steps as Array<{ id?: string; name?: string; run?: string; env?: Record<string, string> }>;

    // No unsigned fallback: missing secrets must fail the run loudly, not
    // skip green, so a bad secret rotation surfaces.
    const gate = steps.find(step => step.id === "gate")!;
    for (const secret of ["MACOS_CERT_P12", "MACOS_CERT_PASSWORD", "NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER"]) {
      expect(Object.values(gate.env ?? {})).toContain(`\${{ secrets.${secret} }}`);
    }
    expect(gate.run).toContain("exit 1");

    // Second-precision timestamp keeps same-day builds monotonic; short
    // SHAs alone don't sort by commit order.
    const version = steps.find(step => step.id === "version")!;
    expect(version.run).toContain("%Y%m%d%H%M%S");

    // The guard must verify assets, not just the tag: gh release create
    // makes the tag itself on first publication, so a tag-only check
    // would let a failed inaugural upload block every retry. It counts
    // the CLI archives and every provenance bundle, so a partial publish
    // is retried instead of skipped.
    const guard = steps.find(step => step.id === "guard")!;
    expect(guard.run).toContain("--json assets");
    for (const asset of [
      "uatu-darwin-arm64.zip",
      "uatu-darwin-x64.zip",
      "uatu-linux-x64.tar.gz",
      "uatu-linux-arm64.tar.gz",
    ]) {
      expect(guard.run).toContain(asset);
      expect(guard.run).toContain(`${asset}.sigstore.json`);
    }

    // Edge binaries are stamped with the edge version (so uatu --version
    // identifies the channel and the formula's self-test passes), and the
    // freshly compiled host binary must pass the smoke gate before either
    // product publishes.
    const names = steps.map(step => step.name ?? "");
    const compile = steps.find(step => step.name === "Cross-compile all CLI targets")!;
    expect(compile.run).toContain("--version");
    expect(stepIndex(names, "Compute edge version")).toBeLessThan(
      stepIndex(names, "Cross-compile all CLI targets"),
    );
    expect(stepIndex(names, "Smoke-test the darwin-arm64 binary")).toBeLessThan(
      stepIndex(names, "Build UatuCode Desktop for both architectures"),
    );

    // Assets before tag: the skip guard keys on the tag, so a failed
    // upload must leave the old tag for the next run to retry.
    const publish = steps.find(step => step.id === "publish")!;
    expect(publish.run!.indexOf("gh release upload")).toBeGreaterThan(-1);
    expect(publish.run!.indexOf("git push -f origin edge")).toBeGreaterThan(
      publish.run!.indexOf("gh release upload"),
    );

    // The tap job reconciles on EVERY successful run (no publish gate) so
    // a transiently failed tap push self-heals without a rebuild; it
    // reads the version from the release's own VERSION asset.
    expect(workflow.jobs["update-tap"].needs).toBe("build");
    expect(workflow.jobs["update-tap"].if).toBeUndefined();
    expect(workflow.jobs["update-tap"].permissions.contents).toBe("read");
    const tapSteps = workflow.jobs["update-tap"].steps as Array<{ run?: string }>;
    expect(tapSteps.some(step => step.run?.includes("--pattern VERSION"))).toBe(true);
    expect(guard.run).toContain("VERSION");

    // The tap job keeps both channel artifacts in lockstep: the uatu-edge
    // formula (unconditional — a complete edge release always has CLI
    // archives; dash token because brew can't load an @edge formula class)
    // and the uatu-desktop@edge cask.
    const tapUpdate = tapSteps.find(step => step.run?.includes("generate-formula.ts"))!;
    expect(tapUpdate.run).toContain("--name uatu-edge --tag edge");
    expect(tapUpdate.run).toContain("generate-cask.ts");
    expect(tapUpdate.run).toContain("--name uatu-desktop@edge --tag edge");
  });

  test("tap update regenerates the formula and tolerates cask-less (unsigned) releases", async () => {
    const workflow = parseYaml(await read(".github/workflows/release.yml"));
    const tap = workflow.jobs["update-tap"].steps.find(
      (step: { name: string }) => step.name === "Update Homebrew formula and cask",
    )!;
    expect(tap.run).toContain("generate-formula.ts");
    expect(tap.run).toContain("generate-cask.ts");
    expect(tap.run).toContain('[ "$cask_status" -ne 2 ]');
  });
});
