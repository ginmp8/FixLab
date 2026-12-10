import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseKeepAwakeMinutes,
  startKeepAwake,
  stopKeepAwake
} from "../bin/keep-awake.js";
import { buildQuerySetupPrompt } from "../dashboard/repository-setup.js";
import { createExecutorLease } from "../dashboard/executor-lease.js";

const cli = fileURLToPath(new URL("../bin/fixlab.js", import.meta.url));

function run(args, cwd, environment = {}, input = undefined, timeout = undefined) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...environment },
    input,
    timeout
  });
}

function unquotedRuntimeArguments(output) {
  const line = output.split(/\r?\n/u).find(value => value.startsWith("ARGS:"));
  assert.ok(line, "the runtime shim must report its launch arguments");
  return line.slice("ARGS:".length).replace(/"([^"]*)"/gu, "$1");
}

async function availableLoopbackPort() {
  const probe = createServer();
  await new Promise((resolvePort, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolvePort);
  });
  const port = probe.address().port;
  await new Promise((resolvePort, reject) => probe.close((error) => error ? reject(error) : resolvePort()));
  return port;
}

function createPackageManagerShims(repository) {
  const executableDirectory = join(repository, "bin");
  mkdirSync(executableDirectory, { recursive: true });
  for (const command of ["npm", "npx"]) {
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? `${command}.cmd` : command
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? '@echo off\r\nif "%1"=="--version" (echo 10.0.0) else (echo [])\r\n'
        : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.0.0; else echo "[]"; fi\n'
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }
  }
  return {
    PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
  };
}

test("help lists supported commands", () => {
  const result = run(["--help"], process.cwd());

  assert.equal(result.status, 0);
  assert.match(result.stdout, /fixlab onboard/);
  assert.match(result.stdout, /fixlab init/);
  assert.match(result.stdout, /fixlab prepare/);
  assert.match(result.stdout, /fixlab authenticate/);
  assert.match(result.stdout, /fixlab setup-queries/);
  assert.match(result.stdout, /fixlab exec/);
  assert.match(result.stdout, /fixlab validate/);
  assert.match(result.stdout, /fixlab dashboard/);
  assert.match(result.stdout, /fixlab chat/);
  assert.match(result.stdout, /fixlab keep-awake/);
  assert.match(result.stdout, /fixlab watch/);
  assert.match(result.stdout, /--keep-awake-minutes <minutes>/);
  assert.match(result.stdout, /chat \[repository\]/);
  assert.match(result.stdout, /fixlab <repository>/);
  assert.match(result.stdout, /--stop/);
  assert.match(result.stdout, /--runtime <agency\|copilot>/);
  assert.match(result.stdout, /--model <model>/);
  assert.match(result.stdout, /--environment <name>/);
  assert.match(result.stdout, /FIXLAB_RUNTIME/);
  assert.match(result.stdout, /FIXLAB_MODEL/);
  assert.match(result.stdout, /HydraFusion/);
  assert.match(result.stdout, /127\.0\.0\.1:4317/);
  assert.match(result.stdout, /docs\/troubleshooting\.md/);
});

test("watch is plan-only until the repository-scoped tool and publication session is explicitly approved", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-watch-"));
  try {
    for (const args of [
      ["init", repository],
      ["-C", repository, "remote", "add", "origin", "https://dev.azure.com/example-org/Example/_git/example-repo"]
    ]) {
      assert.equal(spawnSync("git", args, { encoding: "utf8", windowsHide: true }).status, 0);
    }
    mkdirSync(join(repository, ".github", "fixlab"), { recursive: true });
    writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify({
      environments: ["dev"],
      validation: { commands: { backendRestore: "node restore-fixture.cjs" } },
      pullRequests: { defaultTargetBranch: "develop", requireConfirmation: true },
      ticketAutomation: { tag: "FixLab", areaPaths: ["Example\\Application"] }
    }));
    const args = ["watch", repository, "--runtime", "agency", "--environment", "dev"];
    const plan = run(args, repository);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /"requiresConfirmation": true/);
    assert.match(plan.stdout, /"assignee": "@Me"/);
    assert.match(plan.stdout, /"targetBranch": "develop"/);
    assert.match(plan.stdout, /each assigned checkout's own command-evidence folder/u);
    assert.match(plan.stdout, /No work-item state changes/);
    const preparation = JSON.parse(plan.stdout.slice(0, plan.stdout.lastIndexOf("}") + 1)).dependencyPreparation;
    assert.deepEqual(preparation.commands, { backendRestore: "node restore-fixture.cjs" });
    assert.match(preparation.scope, /Before a fresh owned snapshot enters read-only review/u);
    assert.match(preparation.scope, /No application\/browser startup or sign-in/u);
    assert.equal(existsSync(join(repository, "obj")), false);
    const copilotArgs = ["watch", repository, "--runtime", "copilot", "--model", "gpt-5.3-codex", "--environment", "dev"];
    const copilot = run(copilotArgs, repository);
    assert.equal(copilot.status, 0, copilot.stderr);
    assert.match(copilot.stdout, /"runtime": "copilot"/);
    assert.match(copilot.stdout, /"model": "gpt-5.3-codex"/);
    assert.match(copilot.stdout, /Plan only/);
    const copilotUnapproved = run([...copilotArgs, "--yes", "--once"], repository);
    assert.equal(copilotUnapproved.status, 1);
    assert.match(copilotUnapproved.stderr, /--allow-all-tools/);
    const resolutionPlan = run([...args, "--resolve-on-completion"], repository);
    assert.equal(resolutionPlan.status, 0, resolutionPlan.stderr);
    assert.match(resolutionPlan.stdout, /Resolved after a verified draft PR or a confirmed cause/);
    assert.match(resolutionPlan.stdout, /Plan only/);
    const evidencePlan = run([...args, "--allow-production-evidence"], repository);
    assert.equal(evidencePlan.status, 0, evidencePlan.stderr);
    assert.match(evidencePlan.stdout, /"allowProductionEvidence": true/);
    assert.match(evidencePlan.stdout, /"productionEvidence": \[\]/);
    assert.match(evidencePlan.stdout, /ticket\/correlation-bound production diagnostic readers/);
    assert.match(evidencePlan.stdout, /Plan only/);
    assert.equal(existsSync(join(repository, ".git", "fixlab", "ticket-automation")), false);
    const unapproved = run([...args, "--yes", "--once"], repository);
    assert.equal(unapproved.status, 1);
    assert.match(unapproved.stderr, /--allow-all-tools/);
    const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    mkdirSync(join(repository, "portal"));
    profile.ticketAutomation.migrations = [{ workItemId: 42, allowedPaths: ["portal"] }];
    writeFileSync(profilePath, JSON.stringify(profile));
    const migrationPlan = run(args, repository);
    assert.equal(migrationPlan.status, 0, migrationPlan.stderr);
    const disclosure = JSON.parse(migrationPlan.stdout.slice(0, migrationPlan.stdout.lastIndexOf("}") + 1));
    assert.deepEqual(disclosure.migrations, [{ workItemId: 42, allowedPaths: ["portal"] }]);
    assert.match(migrationPlan.stdout, /Plan only/);
    const unknown = run([...args, "--unknown-watch-option"], repository);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Usage: fixlab watch/);
    assert.equal(existsSync(join(repository, ".git", "fixlab", "ticket-automation")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});


function querySetupFixture(t) {
  const repository = mkdtempSync(join(tmpdir(), "fixlab query setup-"));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  assert.equal(run(["init", repository], repository).status, 0);
  const path = join(repository, ".github", "fixlab", "repository-profile.json");
  const profile = JSON.parse(readFileSync(path, "utf8"));
  profile.environments = ["DEV", "SIT", "PPE", "Test"];
  profile.browserAutomation.testSynthesis = {
    defaultDataSource: "non-production-read-only", mutationMode: "none"
  };
  const save = () => writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`);
  save();
  const sentinel = join(repository, "product-source.txt");
  writeFileSync(sentinel, "preserve product source");
  const bin = join(repository, "bin");
  mkdirSync(bin);
  const probe = join(bin, "runtime-probe.cjs");
  writeFileSync(probe, [
    "const args = process.argv.slice(2);",
    "console.log('RUNTIME_ARGS:' + args.join(' '));",
    "console.log('RUNTIME_ARGV:' + JSON.stringify(args));"
  ].join("\n"));
  for (const runtime of ["agency", "copilot"]) {
    const executable = join(bin, process.platform === "win32" ? `${runtime}.cmd` : runtime);
    writeFileSync(executable, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${probe}" %*\r\n`
      : `#!/bin/sh\n"${process.execPath}" "${probe}" "$@"\n`);
    if (process.platform !== "win32") { chmodSync(executable, 0o755); }
  }
  return { repository, path, profile, save, sentinel, bin,
    environment: { PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` } };
}

test("query setup separates interactive planning from approved repair in both runtimes", (t) => {
  const f = querySetupFixture(t);
  const previous = readFileSync(f.path, "utf8");
  for (const runtime of ["agency", "copilot"]) {
    for (const approved of [false, true]) {
      const result = run(["setup-queries", f.repository, "--environment", "DEV",
        "--runtime", runtime, ...(approved ? ["--yes"] : [])], f.repository, f.environment);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /--plugin-dir .* --agent fixlab:fixlab/u);
      assert.match(result.stdout, /--interactive FixLab query setup (?:PLAN|APPLY) for the selected dev environment/u);
      const argv = JSON.parse(result.stdout.split(/\r?\n/u)
        .find((line) => line.startsWith("RUNTIME_ARGV:")).slice("RUNTIME_ARGV:".length));
      assert.deepEqual(argv.slice(argv.indexOf("--interactive")), [
        "--interactive", buildQuerySetupPrompt({ environment: "dev", approved })
      ]);
      assert.match(result.stdout, approved
        ? /The user approved this setup operation only/
        : /PLAN ONLY: read and report/);
      assert.match(result.stdout, /ALL read-only queries across the approved API scope/u);
      assert.match(result.stdout, /Updating only the profile or agent instructions is not a completed repair/u);
      assert.match(result.stdout, /Do not contact a business API/u);
      assert.match(result.stdout, /fresh reviewed job/u);
      assert.doesNotMatch(result.stdout, /--allow-all|--allow-tool|--add-dir|--no-ask-user|--autopilot|--session-id/u);
      assert.equal(readFileSync(f.path, "utf8"), previous);
      assert.equal(readFileSync(f.sentinel, "utf8"), "preserve product source");
    }
  }
  const testEnvironment = run(["setup-queries", f.repository, "--environment", "Test",
    "--runtime", "copilot"], f.repository, f.environment);
  assert.equal(testEnvironment.status, 0, testEnvironment.stderr);
  assert.match(testEnvironment.stdout, /selected test environment/u);
});

test("query setup rejects unreviewed environments, malformed options and stricter policies before launch", (t) => {
  const f = querySetupFixture(t);
  for (const args of [
    [], ["--environment"], ["--environment", "production"],
    ["--environment", "unknown"], ["--environment", "DEV", "--environment", "SIT"],
    ["--environment", "DEV", "--yes", "--yes"], ["--environment", "DEV", "--allow-all-tools"],
    ["--environment", "DEV", "another-repository"]
  ]) {
    const result = run(["setup-queries", f.repository, "--runtime", "copilot", ...args],
      f.repository, f.environment);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.doesNotMatch(result.stdout, /RUNTIME_ARGS:/u);
    assert.match(result.stderr, /Usage:|non-production|profile environments/u);
  }
  const original = JSON.stringify(f.profile);
  for (const change of ["api", "unit", "production", "synthetic"]) {
    Object.assign(f.profile, JSON.parse(original));
    if (change === "api") { f.profile.browserAutomation.mode = "api"; }
    if (change === "unit") { f.profile.validation.liveTestsRequired = false; }
    if (change === "production") { f.profile.browserAutomation.dataSafety.productionAllowed = true; }
    if (change === "synthetic") {
      Object.assign(f.profile.browserAutomation.testSynthesis, {
        defaultDataSource: "synthetic-intercepted", mutationMode: "intercepted", devReadOnly: false
      });
    }
    f.save();
    const result = run(["setup-queries", f.repository, "--environment", "DEV", "--yes",
      "--runtime", "copilot"], f.repository, f.environment);
    assert.equal(result.status, 1, change);
    assert.doesNotMatch(result.stdout, /RUNTIME_ARGS:/u);
    assert.match(result.stderr, /existing approved non-production browser read scope/u);
  }
});

test("query setup propagates runtime failure without reporting the adapter ready", (t) => {
  const f = querySetupFixture(t);
  const executable = join(f.bin, process.platform === "win32" ? "copilot.cmd" : "copilot");
  writeFileSync(executable, process.platform === "win32"
    ? "@echo off\r\nexit /b 7\r\n" : "#!/bin/sh\nexit 7\n");
  const result = run(["setup-queries", f.repository, "--environment", "DEV", "--yes",
    "--runtime", "copilot"], f.repository, f.environment);
  assert.equal(result.status, 7);
  assert.doesNotMatch(result.stdout, /setup ready|onboarding is ready/u);
});

test("watch recovery CLI validates IDs and confirmation before accessing providers or changing state", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-recovery-"));
  try {
    const review = run(["watch-review", repository, "--ticket", "../42"], repository);
    assert.equal(review.status, 1);
    assert.match(review.stderr, /positive --ticket/);
    const mutatingReview = run(["watch-review", repository, "--ticket", "42", "--yes"], repository);
    assert.equal(mutatingReview.status, 1);
    assert.match(mutatingReview.stderr, /read-only/);
    const recover = run(["watch-recover", repository, "--ticket", "42", "--decision", "retry",
      "--review-token", "a".repeat(64)], repository);
    assert.equal(recover.status, 1);
    assert.match(recover.stderr, /explicitly confirm/);
    assert.equal(existsSync(join(repository, ".git")), false);
  } finally { rmSync(repository, { recursive: true, force: true }); }
});
test("direct shared-mode bug fixing requires dashboard-owned branch acquisition", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-shared-"));
  try {
    mkdirSync(join(repository, ".github", "fixlab"), { recursive: true });
    writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify({
      worktreeSetup: { mode: "shared" }
    }));
    const result = run(["run", repository, "--", "Fix a bug."], repository);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Shared worktree jobs require dashboard-owned branch acquisition/);
    assert.match(result.stderr, /fixlab dashboard or fixlab chat/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("CLI preserves model selection without interpreting request text as flags", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-model-"));
  const executableDirectory = join(repository, "bin");
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    const executable = join(executableDirectory, process.platform === "win32" ? "copilot.cmd" : "copilot");
    writeFileSync(executable, process.platform === "win32"
      ? "@echo off\r\necho ARGS:%*\r\nmore\r\n"
      : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n");
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }
    const environment = {
      PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
      FIXLAB_RUNTIME: "copilot",
      FIXLAB_MODEL: ""
    };
    for (const [options, model] of [
      [["--model", "HydraFusion"], "hydrafusion"],
      [["--model=claude-sonnet-4.5"], "claude-sonnet-4.5"],
      [[], "hydrafusion"]
    ]) {
      const result = run(
        ["run", repository, ...options, "--", "Explain", "--model", "in", "request", "text"],
        repository,
        { ...environment, ...(options.length ? {} : { FIXLAB_MODEL: "hydrafusion" }) }
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(unquotedRuntimeArguments(result.stdout), new RegExp(`--model ${model.replaceAll(".", "\\.")}`));
      assert.equal(result.stdout.includes("--experimental"), model === "hydrafusion");
      assert.match(result.stdout, /Explain --model in request text/);
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("CLI rejects unavailable runtime model selection and unsafe model identifiers", () => {
  for (const [runtime, model, message] of [
    ["agency", "hydrafusion", /copilot runtime/],
    ["copilot", "hydrafusion&whoami", /model must be/]
  ]) {
    const result = run(["run", "--runtime", runtime, "--model", model, "--", "Validate"], process.cwd());
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test("onboard creates a new profile and stops before placeholder setup", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    const result = run(
      ["onboard", repository, "--runtime", "copilot"],
      repository,
      createPackageManagerShims(repository)
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /FixLab onboarding/);
    assert.match(result.stdout, /created a new example profile/i);
    assert.match(result.stdout, /Then rerun fixlab onboard/);
    assert.doesNotMatch(result.stderr, /restore directory is missing/);
    assert.equal(
      existsSync(
        join(
          repository,
          ".github",
          "fixlab",
          "repository-profile.json"
        )
      ),
      true
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("private remediation profiles reach interactive Agency launches without affecting plain Copilot", (t) => {
  const f = querySetupFixture(t);
  f.profile.analysis.securityEvidence = {
    enabled: true, azureDevOpsProjects: [], artifactMappings: [],
    remediation: { agencyProfile: "private-security" }
  };
  f.save();
  for (const runtime of ["agency", "copilot"]) {
    for (const request of [[], ["--", "Review the configured security finding."]]) {
      const result = run(["run", f.repository, "--runtime", runtime, ...request], f.repository, f.environment);
      assert.equal(result.status, 0, result.stderr);
      const argv = JSON.parse(result.stdout.split(/\r?\n/u)
        .find(line => line.startsWith("RUNTIME_ARGV:")).slice("RUNTIME_ARGV:".length));
      assert.equal(argv.includes("--profile"), runtime === "agency");
      if (runtime === "agency") { assert.equal(argv[argv.indexOf("--profile") + 1], "private-security"); }
      assert.equal(argv.includes("--allow-all-tools"), false);
    }
  }
});

test("security evidence is discoverable, opt-in and offline during unapproved onboarding", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-security-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    assert.equal(profile.analysis.securityEvidence.enabled, false);
    const disabled = run(["security-evidence", repository], repository);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(JSON.parse(disabled.stdout).status, "disabled");
    profile.analysis.securityEvidence = {
      enabled: true,
      azureDevOpsProjects: [{ organization: "example-org", project: "Example Project" }],
      artifactMappings: [{ component: "frontend dependencies", paths: ["frontend/package-lock.json"] }]
    };
    const profileBytes = JSON.stringify(profile);
    writeFileSync(profilePath, profileBytes);
    for (const directory of ["frontend", "backend/src"]) {
      mkdirSync(join(repository, directory), { recursive: true });
    }
    writeFileSync(join(repository, "frontend", "package-lock.json"), "{}");
    const environment = createPackageManagerShims(repository);
    const marker = join(repository, "authentication-attempted");
    const az = join(repository, "bin", process.platform === "win32" ? "az.cmd" : "az");
    writeFileSync(az, process.platform === "win32"
      ? `@echo off\r\necho attempted > "${marker}"\r\nexit /b 1\r\n`
      : `#!/bin/sh\nprintf attempted > '${marker}'\nexit 1\n`);
    if (process.platform !== "win32") { chmodSync(az, 0o755); }
    const readiness = run(["security-evidence", repository], repository, environment);
    assert.equal(readiness.status, 2, readiness.stderr);
    assert.equal(JSON.parse(readiness.stdout).sources[0].status, "not-checked");
    assert.equal(JSON.parse(readiness.stdout).scanner.status, "not-configured");
    const onboarding = run(["onboard", repository, "--check-security-access"], repository, environment);
    assert.equal(onboarding.status, 0, onboarding.stderr);
    assert.match(onboarding.stdout, /Security access was not checked/u);
    assert.match(onboarding.stdout, /separate from application setup/u);
    assert.equal(existsSync(marker), false);
    assert.equal(readFileSync(profilePath, "utf8"), profileBytes);
    const denied = run(["security-evidence", repository, "--work-item",
      "https://dev.azure.com/unapproved-org/Other/_workitems/edit/42"], repository, environment);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /allowlist/u);
    assert.equal(existsSync(marker), false);
    for (const args of [
      ["--work-item"], ["--check-access", "--work-item", "https://example.test/42"],
      ["--unknown"], ["--check-access", "--check-access"]
    ]) {
      assert.equal(run(["security-evidence", repository, ...args], repository, environment).status, 1);
    }
    assert.match(run(["--help"], repository).stdout, /fixlab security-evidence/u);
    const checked = run(["security-evidence", repository, "--check-access"], repository, environment);
    assert.equal(checked.status, 2, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).sources[0].status, "access-required");
    assert.equal(existsSync(marker), true);
    assert.equal(readFileSync(profilePath, "utf8"), profileBytes);
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("onboard reuses the repository example and plans setup without executing commands", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.validation.commands.frontendRestore = "node prepare.js";
    profile.validation.commands.backendRestore = "node prepare.js";
    writeFileSync(profilePath, JSON.stringify(profile));
    for (const directory of ["frontend", "backend/src"]) {
      const workingDirectory = join(repository, directory);
      mkdirSync(workingDirectory, { recursive: true });
      writeFileSync(
        join(workingDirectory, "prepare.js"),
        'require("node:fs").writeFileSync("prepared.txt", "ready");'
      );
    }
    writeFileSync(join(repository, "frontend", "package-lock.json"), "{}");
    renameSync(
      profilePath,
      join(repository, ".github", "fixlab", "repository-profile.example.json")
    );

    const result = run(
      ["onboard", repository, "--runtime", "copilot"],
      repository,
      createPackageManagerShims(repository)
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /Reused repository-owned profile example/);
    assert.doesNotMatch(result.stdout, /Then rerun fixlab onboard/);
    assert.deepEqual(JSON.parse(readFileSync(profilePath, "utf8")), profile);
    assert.match(result.stdout, /Repository preparation plan/);
    assert.match(result.stdout, /Playwright setup directory/);
    assert.match(
      result.stdout,
      /No restore or Playwright installation commands were executed/
    );
    assert.equal(
      existsSync(join(repository, "frontend", "prepared.txt")),
      false
    );
    assert.equal(
      existsSync(join(repository, "backend", "src", "prepared.txt")),
      false
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("onboard provisions a worktree only with approval, grants exact dependency paths and stops on restore failure", () => {
  const root = mkdtempSync(join(tmpdir(), "fixlab-cli-worktree-"));
  const source = join(root, "source");
  const repository = join(root, "worktree");
  try {
    mkdirSync(join(source, "frontend"), { recursive: true });
    const git = (...args) => {
      const result = spawnSync("git", ["-C", source, ...args], { encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
    };
    git("init", "--quiet");
    writeFileSync(join(source, "frontend", "prepare.js"),
      'require("node:fs").writeFileSync("prepared.txt", "attempted"); process.exit(3);');
    git("add", "frontend/prepare.js");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture");
    git("worktree", "add", "--quiet", "--detach", repository);
    assert.equal(run(["init", source], source).status, 0);
    const sourceProfile = join(source, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(sourceProfile, "utf8"));
    profile.validation.commands.frontendRestore = "node prepare.js";
    profile.validation.commands.backendRestore = "";
    profile.browserAutomation.testCommand = "playwright test --config=playwright.local.ts";
    profile.worktreeSetup = { files: ["frontend/playwright.local.ts"] };
    writeFileSync(sourceProfile, JSON.stringify(profile));
    writeFileSync(join(source, "frontend", "playwright.local.ts"), "export default {};");
    const dependencies = join(root, "dependencies", "node_modules");
    const playwright = join(dependencies, "@playwright", "test");
    mkdirSync(playwright, { recursive: true });
    writeFileSync(join(playwright, "index.js"),
      "exports.chromium = { launch: async () => ({ close: async () => {} }) };");
    symlinkSync(dependencies, join(repository, "frontend", "node_modules"), "junction");
    const environment = createPackageManagerShims(source);
    const args = ["onboard", repository, "--from", source, "--runtime", "copilot"];
    const plan = run(args, source, environment);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /No files or commands changed/);
    const targetProfile = join(repository, ".github", "fixlab", "repository-profile.json");
    assert.equal(existsSync(targetProfile), false);
    assert.equal(existsSync(join(repository, "frontend", "prepared.txt")), false);
    const approved = run([...args, "--yes"], source, environment);
    assert.notEqual(approved.status, 0);
    assert.match(approved.stdout, /Approved only the listed linked dependency directories/);
    assert.match(approved.stderr, /frontend restore failed/);
    assert.doesNotMatch(approved.stdout, /FixLab onboarding is ready/);
    assert.deepEqual(JSON.parse(readFileSync(targetProfile)).trustedDependencyRoots, [realpathSync(dependencies)]);
    assert.equal(readFileSync(join(repository, "frontend", "playwright.local.ts"), "utf8"), "export default {};");
    assert.equal(readFileSync(join(repository, "frontend", "prepared.txt"), "utf8"), "attempted");
    assert.equal(readFileSync(sourceProfile, "utf8"), JSON.stringify(profile));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("chat opens explicit interactive setup for an incomplete profile and does not start after setup failure", async () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-chat-setup-"));
  const port = await availableLoopbackPort();
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    delete profile.browserAutomation;
    writeFileSync(profilePath, JSON.stringify(profile));
    const environment = createPackageManagerShims(repository);
    const executable = join(repository, "bin", process.platform === "win32" ? "copilot.cmd" : "copilot");
    writeFileSync(executable, process.platform === "win32"
      ? "@echo off\r\necho ARGS:%*\r\nexit /b 7\r\n"
      : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\nexit 7\n");
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }
    const result = run(["chat", repository, "--runtime", "copilot", "--port", String(port)], repository, environment, undefined, 30000);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /Opening the interactive FixLab onboarding session/);
    assert.match(result.stdout, /--interactive/);
    assert.match(result.stdout, /Set up this repository for FixLab/);
    assert.match(result.stderr, /onboarding exited with code 7/);
    assert.doesNotMatch(result.stdout, /FixLab dashboard started/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("onboard validates source arguments before initialization", () => {
  const result = run(["onboard", "--from", "--yes"], process.cwd());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /source checkout after --from/);
});

test("onboard reuse setup plans without changes and rejects separate worktree provisioning", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-reuse-"));
  try {
    assert.equal(spawnSync("git", ["init", "--quiet", repository]).status, 0);
    writeFileSync(join(repository, "tracked.txt"), "fixture");
    assert.equal(spawnSync("git", ["-C", repository, "add", "tracked.txt"]).status, 0);
    assert.equal(spawnSync("git", ["-C", repository, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture"]).status, 0);
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
    const original = readFileSync(profilePath, "utf8");
    const plan = run(["onboard", repository, "--reuse-setup"], repository);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /Reuse existing setup in this checkout/);
    assert.match(plan.stdout, /validation keeps the selected branch/);
    assert.match(plan.stdout, /No files or commands changed/);
    assert.equal(readFileSync(profilePath, "utf8"), original);
    const profile = JSON.parse(original);
    profile.worktreeSetup = { ...profile.worktreeSetup, autoStash: true, refreshAllJobs: true };
    const allJobsProfile = JSON.stringify(profile);
    writeFileSync(profilePath, allJobsProfile);
    const allJobs = run(["onboard", repository, "--reuse-setup"], repository);
    assert.equal(allJobs.status, 0, allJobs.stderr);
    assert.match(allJobs.stdout, /all new job modes, including validation-only and Playwright-only/);
    assert.match(allJobs.stdout, /automatic source stashing: enabled by existing profile/);
    assert.equal(readFileSync(profilePath, "utf8"), allJobsProfile);
    const conflict = run(["onboard", repository, "--reuse-setup", "--from", repository], repository);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /not both/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("onboard reuses browser proof without restoring dependencies or retrying failed sign-in", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-reuse-proof-"));
  try {
    assert.equal(spawnSync("git", ["init", "--quiet", repository]).status, 0);
    writeFileSync(join(repository, "tracked.txt"), "fixture");
    assert.equal(spawnSync("git", ["-C", repository, "add", "tracked.txt"]).status, 0);
    assert.equal(spawnSync("git", ["-C", repository, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture"]).status, 0);
    assert.equal(run(["init", repository], repository).status, 0);
    const frontend = join(repository, "frontend");
    const playwright = join(frontend, "node_modules", "@playwright", "test");
    mkdirSync(playwright, { recursive: true });
    writeFileSync(join(playwright, "index.js"), "exports.chromium = { launch: async () => ({ close: async () => {} }) };");
    mkdirSync(join(frontend, ".edge-profile"));
    writeFileSync(join(frontend, "proof.cjs"), 'require("node:fs").writeFileSync("proof-ran.txt","fresh");process.exit(7);');
    writeFileSync(join(frontend, "login.cjs"), 'require("node:fs").writeFileSync("login-ran.txt","unexpected");');
    const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(profilePath));
    profile.validation.commands = {};
    profile.browserAutomation.authentication = {
      required: true, command: "node login.cjs", proofCommand: "node proof.cjs", statusPaths: [".edge-profile"]
    };
    writeFileSync(profilePath, JSON.stringify(profile));
    const result = run(["onboard", repository, "--reuse-setup", "--yes", "--authenticate"], repository);
    assert.equal(result.status, 7, result.stderr);
    assert.match(result.stdout, /Existing dependencies preserved/);
    assert.match(result.stderr, /No automatic login retry/);
    assert.equal(readFileSync(join(frontend, "proof-ran.txt"), "utf8"), "fresh");
    assert.equal(existsSync(join(frontend, "login-ran.txt")), false);
    assert.equal(JSON.parse(readFileSync(profilePath)).worktreeSetup.mode, "shared");
    writeFileSync(join(frontend, "proof.cjs"), 'require("node:fs").writeFileSync("proof-ran.txt","verified");');
    const verified = run(["onboard", repository, "--reuse-setup", "--yes", "--authenticate"], repository);
    assert.match(verified.stdout, /Existing browser sign-in verified/);
    assert.equal(readFileSync(join(frontend, "proof-ran.txt"), "utf8"), "verified");
    assert.equal(existsSync(join(frontend, "login-ran.txt")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("Windows bootstrap keeps NVM and Node changes explicit", () => {
  const installer = readFileSync(
    fileURLToPath(new URL("../scripts/install-fixlab.ps1", import.meta.url)),
    "utf8"
  );

  assert.match(installer, /\[switch\]\$InstallNode/);
  assert.match(installer, /\[switch\]\$Yes/);
  assert.match(installer, /NVM_HOME/);
  assert.match(installer, /settings\.txt/);
  assert.match(installer, /npm\.cmd/);
  assert.match(installer, /pack --dry-run --ignore-scripts --json/);
  assert.match(installer, /NVM reported success but did not create a coherent/);
  assert.match(installer, /Get-PortableRepairCommand/);
  assert.match(installer, /Portable alternative: \$repairCommand/);
  assert.match(installer, /if \(\$Version\)/);
  assert.match(installer, /\$repairScript\.Replace\("'", "''"\)/);
  assert.match(installer, /\$Root\.Replace\("'", "''"\)/);
  assert.match(installer, /repository has no exact Node\.js pin/);
  assert.match(installer, /pass an exact major\.minor\.patch value/);
  assert.match(installer, /Get-SafeSourceDisplay/);
  assert.match(installer, /\[REDACTED\]/);
  assert.doesNotMatch(installer, /Write-Output "FixLab source: \$Source"/);
  const missingRuntimeBranch = installer.indexOf(
    "if (-not $runtime -and $requestedVersion)"
  );
  const nodeApprovalGate = installer.indexOf(
    "if (-not $Yes)",
    missingRuntimeBranch
  );
  const nvmInstall = installer.indexOf("& $nvmExecutable install");
  assert.ok(missingRuntimeBranch >= 0);
  assert.ok(nodeApprovalGate > missingRuntimeBranch);
  assert.ok(nvmInstall > nodeApprovalGate);
  assert.match(
    installer,
    /Rerun with -InstallNode -Yes to approve the Node\.js installation/
  );
  assert.match(installer, /No changes made.*rerun with -Yes/s);
  assert.doesNotMatch(installer, /nvm\s+uninstall|setx\s+PATH/i);
});

test("portable Node repair is plan-first and checksum verified", () => {
  const repair = readFileSync(
    fileURLToPath(
      new URL("../scripts/repair-node-runtime.ps1", import.meta.url)
    ),
    "utf8"
  );

  assert.match(repair, /\[switch\]\$Yes/);
  assert.match(repair, /https:\/\/nodejs\.org\/dist\//);
  assert.match(repair, /SHASUMS256\.txt/);
  assert.match(repair, /Get-FileHash/);
  assert.match(repair, /-Algorithm SHA256/);
  assert.match(repair, /checksum mismatch/);
  assert.match(repair, /system PATH changes: none/);
  assert.match(repair, /NVM changes: none/);
  assert.match(repair, /\.fixlab-runtime-root/);
  assert.match(repair, /not marked as FixLab-owned/);
  assert.match(repair, /Assert-NoReparsePoints/);
  assert.match(repair, /FileAttributes\]::ReparsePoint/);
  assert.match(repair, /Get-Item[\s\S]*-ErrorAction SilentlyContinue/);
  assert.match(repair, /InspectDescendants/);
  assert.match(repair, /Test-FixLabOwnershipMarker/);
  assert.match(repair, /npm\.cmd/);
  assert.match(repair, /pack --dry-run --ignore-scripts --json/);
  assert.match(repair, /if \(-not \$Yes\)/);
  assert.match(repair, /No changes made/);
  const ownershipCheck = repair.indexOf(
    "if (-not (Test-FixLabOwnershipMarker -Path $ownershipMarker))"
  );
  const existingRuntimeProbe = repair.indexOf(
    "$current = Test-PortableRuntime"
  );
  assert.ok(ownershipCheck >= 0);
  assert.ok(existingRuntimeProbe > ownershipCheck);
  assert.doesNotMatch(repair, /nvm\s+(?:install|uninstall)|setx\s+PATH/i);
});

test("init creates a parseable repository profile", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    const result = run(["init", repository], repository);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );

    assert.equal(result.status, 0);
    assert.equal(existsSync(profilePath), true);
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    assert.equal(profile.browserAutomation.package, "@playwright/test");
    assert.equal(profile.browserAutomation.browser, "chromium");
    assert.equal(profile.browserAutomation.testCommand, "npm run test:e2e");
    assert.deepEqual(profile.browserAutomation.testSynthesis, {
      enabled: true,
      defaultDataSource: "synthetic-intercepted",
      devReadOnly: true,
      ppeReadOnly: true,
      mutationMode: "intercepted",
      requireScenarioEvidence: true
    });
    assert.equal(profile.browserAutomation.authentication.required, false);
    assert.equal(profile.browserAutomation.dataSafety.productionAllowed, false);
    assert.equal(profile.pullRequests.branchNaming.userId, "your-user-id");
    assert.equal(
      profile.pullRequests.branchNaming.prefixTemplate,
      "users/{userId}"
    );
    const promptDirectory = join(repository, ".github", "prompts");
    const expectedPrompts = [
      "fixlab.bugfix.prompt.md",
      "fixlab.intake.prompt.md",
      "fixlab.diagnose.prompt.md",
      "fixlab.reproduce.prompt.md",
      "fixlab.fix.prompt.md",
      "fixlab.validate.prompt.md",
      "fixlab.live-test.prompt.md",
      "fixlab.pr.prompt.md",
      "fixlab.summary.prompt.md"
    ];
    for (const promptName of expectedPrompts) {
      assert.equal(existsSync(join(promptDirectory, promptName)), true);
    }
    const agentPath = join(
      repository,
      ".github",
      "agents",
      "fixlab-autofix.agent.md"
    );
    assert.equal(existsSync(agentPath), true);
    const agent = readFileSync(agentPath, "utf8");
    assert.match(agent, /target: vscode/);
    assert.match(agent, /Fix one reported bug/);
    assert.match(agent, /\.github\/fixlab\/repository-profile\.json/);
    assert.match(agent, /Never select production automatically/);

    const bugfixPrompt = readFileSync(
      join(promptDirectory, "fixlab.bugfix.prompt.md"),
      "utf8"
    );
    assert.match(bugfixPrompt, /agent: fixlab-autofix/);
    assert.match(bugfixPrompt, /smallest complete correction/);
    assert.equal(
      readFileSync(join(promptDirectory, "fixlab.summary.prompt.md"), "utf8"),
      readFileSync(new URL("../prompts/fixlab.summary.prompt.md", import.meta.url), "utf8")
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("init copies the repository example exactly and preserves subsequent local configuration", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-profile-example-"));
  const directory = join(repository, ".github", "fixlab");
  const examplePath = join(directory, "repository-profile.example.json");
  const profilePath = join(directory, "repository-profile.json");
  try {
    mkdirSync(directory, { recursive: true });
    const profile = JSON.parse(readFileSync(new URL("../templates/repository-profile.json", import.meta.url), "utf8"));
    profile.name = "Repository-owned team configuration";
    const example = `${JSON.stringify(profile, null, 2)}\n`;
    writeFileSync(examplePath, example);
    const initialized = run(["init", repository], repository);
    assert.equal(initialized.status, 0, initialized.stderr);
    assert.equal(readFileSync(profilePath, "utf8"), example);
    profile.name = "Developer-local configuration";
    const local = JSON.stringify(profile);
    writeFileSync(profilePath, local);
    writeFileSync(examplePath, "{");
    const repeated = run(["init", repository], repository);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(readFileSync(profilePath, "utf8"), local);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("init rejects invalid repository examples without creating a generic profile or prompts", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-profile-example-"));
  const directory = join(repository, ".github", "fixlab");
  const examplePath = join(directory, "repository-profile.example.json");
  try {
    mkdirSync(directory, { recursive: true });
    for (const contents of ["{", "[]", "null"]) {
      writeFileSync(examplePath, contents);
      const result = run(["init", repository], repository);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Repository profile example/);
      assert.equal(existsSync(join(directory, "repository-profile.json")), false);
      assert.equal(existsSync(join(repository, ".github", "prompts")), false);
    }
    rmSync(examplePath);
    mkdirSync(examplePath);
    const result = run(["init", repository], repository);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must be a regular file/);
    assert.equal(existsSync(join(directory, "repository-profile.json")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("init preserves existing profile and prompt files", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const promptPath = join(
      repository,
      ".github",
      "prompts",
      "fixlab.summary.prompt.md"
    );
    const agentPath = join(
      repository,
      ".github",
      "agents",
      "fixlab-autofix.agent.md"
    );
    writeFileSync(profilePath, '{"name":"custom"}');
    writeFileSync(promptPath, "custom prompt");
    writeFileSync(agentPath, "custom agent");
    const second = run(["init", repository], repository);

    assert.equal(second.status, 0);
    assert.match(second.stdout, /Kept existing FixLab profile/);
    assert.match(
      second.stdout,
      /Existing profiles are preserved and are not upgraded automatically/
    );
    assert.match(
      second.stdout,
      /Profile upgrade required: add browserAutomation\.testSynthesis/
    );
    assert.match(second.stdout, /Kept existing FixLab prompt/);
    assert.match(second.stdout, /Kept existing FixLab agent/);
    assert.equal(readFileSync(profilePath, "utf8"), '{"name":"custom"}');
    assert.equal(readFileSync(promptPath, "utf8"), "custom prompt");
    assert.equal(readFileSync(agentPath, "utf8"), "custom agent");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor blocks when Playwright is unavailable", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    const initialized = run(["init", repository], repository);
    assert.equal(initialized.status, 0);
    assert.match(initialized.stdout, /frontend.*backend.*example paths/i);
    assert.match(initialized.stdout, /Do not create empty application folders/);
    const result = run(["doctor", repository], repository);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  Playwright package/);
    assert.match(result.stdout, /FAIL  Playwright browser/);
    assert.match(result.stdout, /browserAutomation\.workingDirectory/);
    assert.match(result.stdout, /applications\.frontend\.workingDirectory/);
    assert.ok(result.stdout.includes(join(".github", "fixlab", "repository-profile.json")));
    assert.match(result.stdout, /Do not create an empty frontend folder/);
    const setup = run(["setup-playwright", repository, "--yes"], repository);
    assert.equal(setup.status, 1);
    assert.match(setup.stderr, /browserAutomation\.workingDirectory/);
    assert.match(setup.stderr, /Do not create an empty frontend folder/);
    assert.doesNotMatch(setup.stdout, /Planned commands:/);
    assert.equal(existsSync(join(repository, "frontend")), false);
    assert.equal(existsSync(join(repository, "backend")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor and Playwright setup reject a file used as the working directory", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const frontend = join(repository, "frontend");
    writeFileSync(frontend, "preserve this file");
    const result = run(["doctor", repository], repository, createPackageManagerShims(repository));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  Playwright package \(working directory is not a directory:/);
    assert.match(result.stdout, /browserAutomation\.workingDirectory/);
    assert.doesNotMatch(result.stdout, /FAIL  Frontend package manager/);
    const setup = run(["setup-playwright", repository, "--yes"], repository);
    assert.equal(setup.status, 1);
    assert.match(setup.stderr, /working directory is not a directory:/);
    assert.doesNotMatch(setup.stdout, /Planned commands:/);
    assert.equal(readFileSync(frontend, "utf8"), "preserve this file");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor explains a missing Playwright package in an existing empty directory", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(join(repository, "frontend"));
    const result = run(["doctor", repository], repository, createPackageManagerShims(repository));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  Playwright package \(install @playwright\/test/);
    assert.match(result.stdout, /browserAutomation\.workingDirectory/);
    assert.match(result.stdout, /An empty frontend folder does not configure the application/);
    assert.match(result.stdout, /fixlab setup-playwright/);
    assert.equal(existsSync(join(repository, "frontend", "node_modules")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("Playwright directory guidance preserves API-only checks and frontend fallback", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const path = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(path, "utf8"));
    profile.browserAutomation.mode = "api";
    profile.browserAutomation.workingDirectory = "api-tests";
    writeFileSync(path, JSON.stringify(profile));
    const result = run(["doctor", repository], repository);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  Playwright API \(working directory is missing:/);
    assert.ok(result.stdout.includes(join(repository, "api-tests")));
    assert.doesNotMatch(result.stdout, /Playwright browser/);
    delete profile.browserAutomation.workingDirectory;
    profile.applications.frontend.workingDirectory = "ui-app";
    writeFileSync(path, JSON.stringify(profile));
    const setup = run(["setup-playwright", repository, "--yes"], repository);
    assert.equal(setup.status, 1);
    assert.ok(setup.stderr.includes(join(repository, "ui-app")));
    assert.match(setup.stderr, /applications\.frontend\.workingDirectory/);
    assert.doesNotMatch(setup.stdout, /Planned commands:/);
    assert.equal(existsSync(join(repository, "api-tests")), false);
    assert.equal(existsSync(join(repository, "ui-app")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only Doctor initializes request contexts without launching a browser or proving sign-in", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-api-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const path = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(path, "utf8"));
    profile.applications = { backend: {
      workingDirectory: ".", command: "dotnet run", port: 5087,
      healthUrl: "http://127.0.0.1:5087/health"
    } };
    profile.browserAutomation.mode = "api";
    profile.browserAutomation.workingDirectory = ".";
    delete profile.browserAutomation.browser;
    profile.browserAutomation.testSynthesis.defaultDataSource = "non-production-read-only";
    profile.browserAutomation.testSynthesis.mutationMode = "none";
    profile.browserAutomation.dataSafety.allowedOrigins = ["http://127.0.0.1:5087"];
    profile.browserAutomation.dataSafety.allowedMethods = ["GET"];
    delete profile.validation.commands.frontendRestore;
    writeFileSync(path, JSON.stringify(profile));
    const packageDirectory = join(repository, "node_modules", "@playwright", "test");
    mkdirSync(packageDirectory, { recursive: true });
    const modulePath = join(packageDirectory, "index.js");
    writeFileSync(modulePath,
      "exports.request = { newContext: async () => ({ dispose: async () => {} }) }; exports.chromium = { launch: () => { throw Error('browser-must-not-launch'); } };");
    const result = run(["doctor", repository], repository);
    assert.match(result.stdout, /PASS  Live-test profile/);
    assert.match(result.stdout, /PASS  Playwright API \(APIRequestContext initialized without a browser\)/);
    assert.match(result.stdout, /Doctor does not prove API health or API authentication/);
    assert.doesNotMatch(result.stdout + result.stderr, /Playwright browser|browser-must-not-launch/);
    const ready = run(["setup-playwright", repository], repository);
    assert.equal(ready.status, 0, ready.stderr);
    assert.match(ready.stdout, /Playwright is already ready/);
    writeFileSync(modulePath, "exports.request = { newContext: async () => { throw Error('fixture-sensitive-detail'); } };");
    const failed = run(["doctor", repository], repository);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /FAIL  Playwright API/);
    assert.doesNotMatch(failed.stdout + failed.stderr, /fixture-sensitive-detail/);
    rmSync(join(repository, "node_modules"), { recursive: true, force: true });
    const plan = run(["setup-playwright", repository], repository);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /npm install --save-dev @playwright\/test/);
    assert.doesNotMatch(plan.stdout, /playwright install/);
    profile.browserAutomation.mode = "unsupported";
    writeFileSync(path, JSON.stringify(profile));
    const invalid = run(["setup-playwright", repository, "--yes"], repository);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /browserAutomation.mode must be browser or api/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor and prepare block a broken frontend package manager", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    mkdirSync(join(repository, "frontend"), { recursive: true });
    mkdirSync(join(repository, "backend", "src"), { recursive: true });
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "npm.cmd" : "npm"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\nif \"%1\"==\"--version\" (\r\n  echo 11.17.0\r\n  exit /b 0\r\n)\r\necho TypeError: Class extends value undefined is not a constructor or null 1>&2\r\nexit /b 1\r\n"
        : "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  printf '%s\\n' '11.17.0'\n  exit 0\nfi\nprintf '%s\\n' 'TypeError: Class extends value undefined is not a constructor or null' >&2\nexit 1\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }
    const path = [
      executableDirectory,
      process.env.PATH
    ].filter(Boolean).join(process.platform === "win32" ? ";" : ":");

    const doctorResult = run(["doctor", repository], repository, {
      PATH: path
    });
    assert.equal(doctorResult.status, 1);
    assert.match(doctorResult.stdout, /FAIL  Frontend package manager/);
    assert.match(
      doctorResult.stdout,
      /align the active Node\.js and npm installation/
    );

    const prepareResult = run(
      ["prepare", repository, "--yes"],
      repository,
      { PATH: path }
    );
    assert.equal(prepareResult.status, 1);
    assert.match(prepareResult.stdout, /FAIL  Frontend package manager/);
    assert.match(
      prepareResult.stderr,
      /stopped before dependency restore/
    );
    assert.match(prepareResult.stderr, /docs\/troubleshooting\.md/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor and dashboard block an incomplete live-test profile", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    delete profile.browserAutomation.testCommand;
    profile.browserAutomation.authentication = {};
    profile.browserAutomation.dataSafety.productionAllowed = true;
    writeFileSync(profilePath, JSON.stringify(profile));

    const result = run(["doctor", repository], repository);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  Live-test profile/);
    assert.match(result.stdout, /browserAutomation\.testCommand/);
    assert.match(result.stdout, /browserAutomation\.authentication\.required/);
    assert.match(result.stdout, /browserAutomation\.dataSafety\.productionAllowed=false/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor blocks until required browser authentication is complete", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.browserAutomation.authentication = {
      required: true,
      command: "npm run test:e2e:auth",
      statusPaths: ["e2e/.auth/user.json"]
    };
    writeFileSync(profilePath, JSON.stringify(profile));

    const result = run(["doctor", repository], repository);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  Live-test profile/);
    assert.match(result.stdout, /browserAutomation authentication is not ready/);
    assert.match(result.stdout, /e2e\/\.auth\/user\.json/);
    assert.match(result.stderr, /Next action: run "npm run test:e2e:auth"/);
    assert.match(result.stderr, /complete interactive sign-in/);
    assert.match(result.stderr, /docs\/troubleshooting\.md/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor redacts secrets from authentication command guidance", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.browserAutomation.authentication = {
      required: true,
      command:
        "cross-env TOKEN=super-secret npm run auth --password hunter2 --url https://user:pass@example.test",
      statusPaths: ["e2e/.auth/user.json"]
    };
    writeFileSync(profilePath, JSON.stringify(profile));

    const result = run(["doctor", repository], repository);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /TOKEN=\[REDACTED\]/);
    assert.match(result.stderr, /--password \[REDACTED\]/);
    assert.match(result.stderr, /https:\/\/user:\[REDACTED\]@example\.test/);
    assert.doesNotMatch(result.stderr, /super-secret|hunter2|user:pass/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("authenticate runs the repository-owned command from the configured directory", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const frontendDirectory = join(repository, "frontend");
    mkdirSync(frontendDirectory);
    writeFileSync(
      join(frontendDirectory, "authenticate-fixture.js"),
      [
        'const { mkdirSync, writeFileSync } = require("node:fs");',
        'mkdirSync("e2e/.auth", { recursive: true });',
        'writeFileSync("e2e/.auth/user.json", process.env.E2E_START ?? "missing");'
      ].join("\n")
    );
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.browserAutomation.workingDirectory = "frontend";
    profile.browserAutomation.authentication = {
      required: true,
      command: "node authenticate-fixture.js --token super-secret",
      environment: {
        E2E_START: "npm run start:test"
      },
      statusPaths: ["e2e/.auth/user.json"]
    };
    writeFileSync(profilePath, JSON.stringify(profile));

    const planned = run(["authenticate", repository], repository);
    assert.equal(planned.status, 0);
    assert.match(planned.stdout, /Browser authentication plan/);
    assert.match(planned.stdout, /--token \[REDACTED\]/);
    assert.match(planned.stdout, /working directory: .*frontend/);
    assert.match(planned.stdout, /environment: E2E_START/);
    assert.doesNotMatch(planned.stdout, /super-secret|npm run start:test/);
    assert.equal(
      existsSync(join(frontendDirectory, "e2e", ".auth", "user.json")),
      false
    );

    const executed = run(
      ["authenticate", repository, "--yes"],
      repository
    );
    assert.equal(executed.status, 0);
    assert.match(
      executed.stdout,
      /Browser authentication helper completed and required state is present; this does not prove sign-in/
    );
    assert.match(executed.stdout, /authenticated browser proof for the selected job and environment/);
    assert.doesNotMatch(executed.stdout, /required state is ready/);
    assert.equal(
      readFileSync(
        join(frontendDirectory, "e2e", ".auth", "user.json"),
        "utf8"
      ),
      "npm run start:test"
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor blocks when the repository-pinned .NET SDK cannot resolve", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    writeFileSync(
      join(repository, "global.json"),
      JSON.stringify({ sdk: { version: "8.0.421" } })
    );
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "dotnet.cmd" : "dotnet"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho A compatible .NET SDK was not found. 1>&2\r\nexit /b 1\r\n"
        : "#!/bin/sh\nprintf '%s\\n' 'A compatible .NET SDK was not found.' >&2\nexit 1\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const isolatedPath =
      process.platform === "win32"
        ? [
            executableDirectory,
            join(process.env.SystemRoot, "System32"),
            process.env.SystemRoot
          ].join(";")
        : `${executableDirectory}:/usr/bin:/bin`;
    const result = run(["doctor", repository], repository, {
      PATH: isolatedPath
    });

    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /FAIL  \.NET SDK \(requires 8\.0\.421 from .*global\.json\)/
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("doctor launches the configured Playwright browser", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const playwrightDirectory = join(
      repository,
      "frontend",
      "node_modules",
      "@playwright",
      "test"
    );
    mkdirSync(playwrightDirectory, { recursive: true });
    writeFileSync(
      join(playwrightDirectory, "index.js"),
      "exports.chromium = { launch: async (options) => { if (options.channel !== 'msedge') throw new Error('missing Edge channel'); return { close: async () => {} }; } };"
    );
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.browserAutomation.channel = "msedge";
    writeFileSync(profilePath, JSON.stringify(profile));

    const result = run(["doctor", repository], repository);

    assert.match(result.stdout, /PASS  Playwright package/);
    assert.doesNotMatch(result.stdout, /FixLab is ready for/);
    assert.match(result.stdout, /does not prove an authenticated browser session/);
    assert.match(
      result.stdout,
      /PASS  Playwright browser \(chromium channel msedge launched successfully\)/
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("prepare plans and runs repository-owned restore commands", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.validation.commands.frontendRestore = "node prepare.js";
    profile.validation.commands.backendRestore = "node prepare.js";
    writeFileSync(profilePath, JSON.stringify(profile));

    for (const application of ["frontend", "backend/src"]) {
      const workingDirectory = join(repository, application);
      mkdirSync(workingDirectory, { recursive: true });
      writeFileSync(
        join(workingDirectory, "prepare.js"),
        'require("node:fs").writeFileSync("prepared.txt", "ready");'
      );
    }

    const planned = run(["prepare", repository], repository);
    assert.equal(planned.status, 0);
    assert.match(planned.stdout, /Repository preparation plan/);
    assert.match(planned.stdout, /No commands executed/);
    assert.equal(
      existsSync(join(repository, "frontend", "prepared.txt")),
      false
    );

    const backendOnly = run(["prepare", repository, "--application=backend", "--yes"], repository);
    assert.equal(backendOnly.status, 0, backendOnly.stderr);
    assert.equal(existsSync(join(repository, "backend", "src", "prepared.txt")), true);
    assert.equal(existsSync(join(repository, "frontend", "prepared.txt")), false);
    assert.equal(run(["prepare", repository, "--application=unknown", "--yes"], repository).status, 1);
    const prepared = run(["prepare", repository, "--yes"], repository);
    assert.equal(prepared.status, 0);
    assert.match(prepared.stdout, /PASS  frontend restore/);
    assert.match(prepared.stdout, /PASS  backend restore/);
    assert.equal(
      readFileSync(join(repository, "frontend", "prepared.txt"), "utf8"),
      "ready"
    );
    assert.equal(
      readFileSync(join(repository, "backend", "src", "prepared.txt"), "utf8"),
      "ready"
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("prepare restore failures include troubleshooting guidance", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.validation.commands.frontendRestore =
      'node -e "process.exit(7)"';
    delete profile.validation.commands.backendRestore;
    writeFileSync(profilePath, JSON.stringify(profile));
    mkdirSync(join(repository, "frontend"), { recursive: true });

    const result = run(["prepare", repository, "--yes"], repository);

    assert.equal(result.status, 7);
    assert.match(result.stderr, /frontend restore failed/);
    assert.match(result.stderr, /docs\/troubleshooting\.md/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("setup-playwright plans approved repository-local commands without changing files", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const frontend = join(repository, "frontend");
    mkdirSync(frontend, { recursive: true });
    writeFileSync(join(frontend, "package-lock.json"), "{}");

    const result = run(
      ["setup-playwright", repository],
      repository,
      createPackageManagerShims(repository)
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /Detected package manager: npm/);
    assert.match(result.stdout, /npm install --save-dev @playwright\/test/);
    assert.match(result.stdout, /npx playwright install chromium/);
    assert.match(result.stdout, /No changes made/);
    assert.equal(existsSync(join(frontend, "node_modules")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("validate requires a numeric pull request", () => {
  const result = run(["validate", "--pr", "invalid"], process.cwd());

  assert.equal(result.status, 1);
  assert.match(result.stderr, /only digits/);
});

test("repository commands reject pull request URLs", () => {
  const result = run(
    [
      "doctor",
      "https://example.test/project/_git/application/pullrequest/123"
    ],
    process.cwd()
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be a local directory, not a URL/);
  assert.match(result.stderr, /fixlab validate --pr <number>/);
  assert.doesNotMatch(result.stderr, /https:\\/);
});

test("dashboard rejects invalid ports before starting", () => {
  const result = run(["dashboard", "--port", "70000"], process.cwd());

  assert.equal(result.status, 1);
  assert.match(result.stderr, /integer between 1 and 65535/);
});

test("dashboard rejects unknown options before starting", () => {
  const result = run(["dashboard", "--public"], process.cwd());

  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown dashboard option/);
});

test("dashboard diagnostics requires explicit Copilot capture rather than stop or Agency", () => {
  for (const [args, expected] of [
    [["--diagnostics", "--stop"], /cannot be combined/],
    [["--diagnostics", "--runtime", "agency"], /requires --runtime copilot/]
  ]) {
    const result = run(["dashboard", ...args], process.cwd());
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

async function verifyDashboardActivation(prepareRequested) {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-dashboard-example-"));
  const port = await availableLoopbackPort();
  const directory = join(repository, ".github", "fixlab");
  mkdirSync(directory, { recursive: true });
  const profile = JSON.parse(readFileSync(new URL("../templates/repository-profile.json", import.meta.url), "utf8"));
  profile.name = "Reviewed team dashboard";
  profile.browserAutomation.workingDirectory = "browser";
  profile.browserAutomation.authentication = {
    required: true, command: "node authenticate.js", statusPaths: [".auth/state.json"]
  };
  profile.validation.commands.frontendRestore = "node prepare.js";
  profile.validation.commands.backendRestore = "node prepare.js";
  profile.validation.commands.browserRestore = "node prepare.js";
  const example = `${JSON.stringify(profile, null, 2)}\n`;
  writeFileSync(join(directory, "repository-profile.example.json"), example);
  for (const name of ["frontend", "backend/src", "browser"]) {
    const workingDirectory = join(repository, name);
    mkdirSync(workingDirectory, { recursive: true });
    writeFileSync(join(workingDirectory, "prepare.js"),
      'const fs = require("node:fs"); const path = require("node:path"); ' +
      'fs.writeFileSync("prepared.txt", "ready"); ' +
      (name === "browser"
        ? 'const directory = path.join("node_modules", "@playwright", "test"); ' +
          'fs.mkdirSync(directory, { recursive: true }); ' +
          'fs.writeFileSync(path.join(directory, "index.js"), "exports.chromium = { launch: async () => ({ close: async () => {} }) };");'
        : ""));
  }
  let resolveStarted;
  let rejectStarted;
  const started = new Promise((resolveStart, rejectStart) => {
    resolveStarted = resolveStart;
    rejectStarted = rejectStart;
  });
  const child = spawn(process.execPath, [
    cli, "dashboard", repository, "--port", String(port), "--runtime", "copilot", "--diagnostics",
    ...(prepareRequested ? ["--prepare", "--yes"] : [])
  ], {
    cwd: repository, stdio: ["ignore", "pipe", "pipe"]
  });
  const exited = new Promise((resolveExit) => {
    child.once("exit", resolveExit);
    child.once("error", resolveExit);
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes(`FixLab dashboard: http://127.0.0.1:${port}`)) {
      resolveStarted();
    }
  });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  child.once("error", rejectStarted);
  child.once("exit", (code) => rejectStarted(new Error(`Dashboard exited with ${code}: ${errors}`)));
  const timer = setTimeout(() => rejectStarted(new Error(`Dashboard startup timed out: ${errors}`)), 30000);
  try {
    await started;
    const baseUrl = `http://127.0.0.1:${port}`;
    const statusResponse = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.readiness.configurationReady, true, status.readiness.error);
    assert.equal(status.readiness.profileReady, false);
    assert.match(status.readiness.error, /authentication is not ready/);
    assert.equal(status.readiness.profileName, profile.name);
    assert.equal(readFileSync(join(directory, "repository-profile.json"), "utf8"), example);
    assert.equal(existsSync(join(repository, ".github", "prompts")), false);
    assert.equal(existsSync(join(repository, ".github", "agents")), false);
    assert.equal(status.job, null);
    const sessionResponse = await fetch(`${baseUrl}/api/session`);
    assert.equal(sessionResponse.status, 200);
    const session = await sessionResponse.json();
    assert.equal(session.frontend.running, false);
    assert.equal(session.authentication.running, false);
    assert.equal(existsSync(join(repository, "browser", ".auth", "state.json")), false);
    for (const name of ["frontend", "backend/src", "browser"]) {
      assert.equal(existsSync(join(repository, name, "prepared.txt")), prepareRequested);
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    await exited;
    rmSync(repository, { recursive: true, force: true });
  }
}

test("dashboard activates a fresh checkout without starting work or applications", () =>
  verifyDashboardActivation(false));

test("dashboard prepares and activates a fresh checkout without starting work or applications", () =>
  verifyDashboardActivation(true));

test("dashboard preparation requires approval, honors executor ownership, and stops after a failed restore", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-dashboard-prepare-"));
  let lease;
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const path = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(path, "utf8"));
    profile.validation.commands.frontendRestore = "node prepare.js";
    profile.validation.commands.backendRestore = "node prepare.js";
    writeFileSync(path, JSON.stringify(profile));
    for (const name of ["frontend", "backend/src"]) {
      const directory = join(repository, name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "prepare.js"),
        'require("node:fs").writeFileSync("prepared.txt", "attempted"); process.exit(7);');
    }
    const args = ["dashboard", repository, "--prepare"];
    const plan = run(args, repository, createPackageManagerShims(repository));
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /No dashboard started/);
    assert.equal(existsSync(join(repository, "frontend", "prepared.txt")), false);
    lease = createExecutorLease(repository, randomUUID()).acquire(randomUUID());
    const busy = run([...args, "--yes"], repository);
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /executor|ownership|lease/i);
    assert.equal(existsSync(join(repository, "frontend", "prepared.txt")), false);
    lease.release();
    lease = null;
    const failed = run([...args, "--yes"], repository);
    assert.equal(failed.status, 7, failed.stderr);
    assert.doesNotMatch(failed.stdout, /FixLab dashboard:/);
    assert.equal(existsSync(join(repository, "frontend", "prepared.txt")), true);
    assert.equal(existsSync(join(repository, "backend", "src", "prepared.txt")), false);
    lease = createExecutorLease(repository, randomUUID()).acquire(randomUUID());
  } finally {
    lease?.release();
    rmSync(repository, { recursive: true, force: true });
  }
});

test("dashboard rejects setup approval without a preparation request", () => {
  const result = run(["dashboard", "--yes"], process.cwd());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--yes requires --prepare/);
});

test("dashboard browser opening is opt-in, including after onboarding", () => {
  const content = readFileSync(cli, "utf8");
  assert.match(
    content,
    /function parseDashboardArguments\(args\) \{[\s\S]*?let open = false;/
  );
  assert.match(content, /if \(argument === "--open"\) \{\s+open = true;/);
  assert.match(
    content,
    /return dashboard\(repository, DEFAULT_DASHBOARD_PORT, false, runtime, 0, model\);/
  );
  const missing = join(tmpdir(), `fixlab-browser-opt-in-${process.pid}`);
  const result = run(["dashboard", missing, "--open"], process.cwd());
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /unknown dashboard option/);
  assert.match(result.stderr, /Cannot start FixLab dashboard/);
});

test("keep-awake validates bounded timers", () => {
  assert.equal(parseKeepAwakeMinutes("90"), 90);
  assert.throws(
    () => parseKeepAwakeMinutes("0"),
    /integer between 1 and 1440/
  );
  assert.throws(
    () => parseKeepAwakeMinutes("1441"),
    /integer between 1 and 1440/
  );

  const result = run(["keep-awake", "--minutes", "0"], process.cwd());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /integer between 1 and 1440/);
});

test("keep-awake uses an owned Windows execution-state process", async () => {
  let invocation;
  const child = new EventEmitter();
  child.exitCode = null;
  child.kill = (signal) => {
    invocation.signal = signal;
    child.exitCode = 0;
    return true;
  };
  const handle = startKeepAwake(30, {
    platform: "win32",
    stdio: "ignore",
    startupDelayMs: 0,
    spawnProcess(command, args, options) {
      invocation = { command, args, options };
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }
  });

  await handle.ready;
  assert.equal(invocation.command, "pwsh");
  assert.deepEqual(invocation.args.slice(0, 3), [
    "-NoProfile",
    "-NonInteractive",
    "-Command"
  ]);
  assert.match(invocation.args[3], /SetThreadExecutionState/);
  assert.match(invocation.args[3], /executionState -eq 0/);
  assert.match(invocation.args[3], /Start-Sleep -Seconds 1800/);
  assert.equal(invocation.options.shell, false);
  stopKeepAwake(handle);
  assert.equal(invocation.signal, "SIGTERM");
});

test("keep-awake rejects startup failures before reporting success", async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.kill = () => true;
  const handle = startKeepAwake(30, {
    platform: "linux",
    stdio: "ignore",
    startupDelayMs: 0,
    spawnProcess() {
      queueMicrotask(() => {
        const error = new Error("systemd-inhibit was not found");
        error.code = "ENOENT";
        child.emit("error", error);
      });
      return child;
    }
  });

  await assert.rejects(handle.ready, /systemd-inhibit was not found/);
});

test("dashboard rejects invalid keep-awake timers before starting", () => {
  const result = run(
    ["dashboard", "--keep-awake-minutes", "forever"],
    process.cwd()
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /integer between 1 and 1440/);
});

test("dashboard rejects a missing repository before starting", () => {
  const missing = join(tmpdir(), `fixlab-missing-${Date.now()}`);
  const result = run(["dashboard", missing, "--no-open"], process.cwd());

  assert.equal(result.status, 1);
  assert.match(result.stderr, /repository does not exist/);
});

test("dashboard stop succeeds when no owned dashboard is registered", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    const result = run(["dashboard", repository, "--stop"], repository);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /No running FixLab dashboard is registered/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("dashboard stop rejects a substituted control directory", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const target = mkdtempSync(join(tmpdir(), "fixlab-control-target-"));
  const identity = createHash("sha256")
    .update(resolve(repository))
    .digest("hex")
    .slice(0, 20);
  const controlRoot = join(tmpdir(), "fixlab-dashboard-control");
  const controlDirectory = join(controlRoot, identity);

  try {
    mkdirSync(controlRoot, { recursive: true });
    symlinkSync(
      target,
      controlDirectory,
      process.platform === "win32" ? "junction" : "dir"
    );

    const result = run(["dashboard", repository, "--stop"], repository);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /not a trusted local directory/);
  } finally {
    if (existsSync(controlDirectory)) {
      unlinkSync(controlDirectory);
    }
    rmSync(target, { recursive: true, force: true });
    rmSync(repository, { recursive: true, force: true });
  }
});

test("chat validates a repository before starting a missing dashboard", () => {
  const missing = join(tmpdir(), `fixlab-chat-missing-${Date.now()}`);
  const result = run(
    ["chat", missing, "--port", "4319"],
    process.cwd()
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /repository does not exist/);
});

test("run passes the stable Copilot FixLab agent through Agency with real DEV reads from new onboarding defaults", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.workflow.publication = "ready";
    profile.pullRequests.reviewTeams = ["@example-org/review-team"];
    writeFileSync(profilePath, JSON.stringify(profile));
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "agency.cmd" : "agency"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho ARGS:%*\r\nmore\r\n"
        : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const result = run(
      [
        "run",
        repository,
        "--environment",
        "development",
        "--",
        "repair",
        "the",
        "defect"
      ],
      repository,
      {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      }
    );

    assert.equal(result.status, 0);
    assert.match(
      unquotedRuntimeArguments(result.stdout),
      /copilot --session-id [a-f0-9-]{36} -- --plugin-dir [^\r\n]+ --agent fixlab:fixlab/
    );
    assert.doesNotMatch(result.stdout, /--interactive/);
    assert.match(result.stdout, /Use development as the user-selected validation environment/);
    assert.match(result.stdout, /Do not silently fall back/);
    assert.match(result.stdout, /primary business-data source/);
    assert.match(result.stdout, /Verified read-only POST searches:/u);
    assert.match(result.stdout, /policy blocker, not backend unavailability/u);
    assert.match(result.stdout, /synthetic pass proves the UI behavior only/);
    assert.match(result.stdout, /FIXLAB_ACTIVITY/);
    assert.match(result.stdout, /FIXLAB_TEST/);
    assert.match(result.stdout, /transient validation artifacts/);
    assert.match(result.stdout, /publish the authorized PR by marking it ready for review/);
    assert.match(result.stdout, /Do not wait for remote PR CI or build completion before publication/);
    assert.match(result.stdout, /Verify the PR is no longer draft before reporting the PR stage passed/);
    assert.match(result.stdout, /\*\.auth\.spec\.ts/);
    assert.match(result.stdout, /Request: repair the defect/);
    assert.match(result.stdout, /PR team approval:/);
    assert.match(result.stdout, /Reviewed team identities: \["@example-org\/review-team"\]/);
    profile.workflow.publication = "draft";
    writeFileSync(profilePath, JSON.stringify(profile));
    const draft = run(["run", repository, "--environment", "development", "--", "fix then request live testing"],
      repository, { PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` });
    assert.equal(draft.status, 0, draft.stderr);
    assert.match(draft.stdout, /Automatic live validation:/);
    assert.doesNotMatch(draft.stdout, /Prompted draft handoff:|Wait for the user's explicit choice/);
    assert.match(draft.stdout, /Work-item validation evidence:/);
    assert.match(draft.stdout, /User-friendly updates:/);
    assert.match(draft.stdout, /verified clickable PR link containing the fix/);
    profile.workflow.askBeforeLiveTests = true;
    writeFileSync(profilePath, JSON.stringify(profile));
    const prompted = run(["run", repository, "--environment", "development", "--", "fix then request live testing"],
      repository, { PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` });
    assert.equal(prompted.status, 0, prompted.stderr);
    assert.match(prompted.stdout, /Prompted draft handoff:/);
    assert.match(prompted.stdout, /Wait for the user's explicit choice/);
    profile.workflow.askBeforeLiveTests = false;
    writeFileSync(profilePath, JSON.stringify(profile));
    const unverified = run([
      "run", repository, "--environment", "development", "--draft-without-checks",
      "--skip-live-tests", "--deployed-backend", "--", "prepare the code-only draft"
    ], repository, {
      PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
    });
    assert.equal(unverified.status, 0, unverified.stderr);
    assert.match(unverified.stdout, /Explicit unverified draft/);
    assert.match(unverified.stdout, /deferValidation=true; skipLiveTests=true; useDeployedBackend=true/);
    assert.match(unverified.stdout, /isDraft=true/);
    assert.doesNotMatch(unverified.stdout, /publish the authorized PR by marking it ready/);
    assert.doesNotMatch(unverified.stdout, /Prompted draft handoff:|Automatic live validation:/);
    assert.doesNotMatch(unverified.stdout, /Work-item validation evidence:/);
    assert.match(unverified.stdout, /Request: prepare the code-only draft/);
    const validation = run(
      ["validate", repository, "--pr", "123", "--runtime", "agency"],
      repository,
      { PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` }
    );
    assert.equal(validation.status, 0);
    assert.match(validation.stdout, /Do not publish a pull request or change its draft status in read-only mode/);
    assert.doesNotMatch(validation.stdout, /gh pr ready|az repos pr update/);
    assert.doesNotMatch(validation.stdout, /Prompted draft handoff:|Automatic live validation:/);
    assert.doesNotMatch(validation.stdout, /Work-item validation evidence:/);
    assert.doesNotMatch(validation.stdout, /User-friendly updates:/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

for (const runtime of ["agency", "copilot"]) {
  test(`${runtime} API-only CLI guidance never offers browser interception or synthetic fallback`, () => {
    const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-api-"));
    try {
      assert.equal(run(["init", repository], repository).status, 0);
      const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
      const profile = JSON.parse(readFileSync(profilePath, "utf8"));
      profile.browserAutomation.mode = "api";
      profile.browserAutomation.testSynthesis.defaultDataSource = "non-production-read-only";
      profile.browserAutomation.testSynthesis.mutationMode = "none";
      writeFileSync(profilePath, JSON.stringify(profile));
      const executableDirectory = join(repository, "bin");
      mkdirSync(executableDirectory);
      const executable = join(executableDirectory, process.platform === "win32" ? `${runtime}.cmd` : runtime);
      writeFileSync(executable, process.platform === "win32"
        ? "@echo off\r\nmore\r\n" : "#!/bin/sh\ncat\n");
      if (process.platform !== "win32") {
        chmodSync(executable, 0o755);
      }
      const environment = {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      };
      for (const readOnly of [false, true]) {
        const result = run(readOnly
          ? ["validate", repository, "--pr", "123", "--runtime", runtime]
          : ["run", repository, "--runtime", runtime, "--environment", "development", "--", "Check the API."],
        repository, environment);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /APIRequestContext/);
        assert.match(result.stdout, /synthetic responses never prove a live API passed/);
        if (!readOnly) {
          assert.match(result.stdout, /Use development as the user-selected validation environment/);
        }
        assert.doesNotMatch(result.stdout, /intercept every mutating request|Fall back to synthetic-intercepted data|When fallback occurs, emit|synthetic pass proves the UI behavior only/);
      }
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });
}

test("direct run and validate preserve dashboard-owned staged validation", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-staged-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const path = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(path, "utf8"));
    profile.browserAutomation.validationPhases = {
      syntheticScript: "test:synthetic", businessWriteScript: "test:business"
    };
    writeFileSync(path, JSON.stringify(profile));
    for (const args of [
      ["run", repository, "--", "Validate the configured journey."],
      ["validate", repository, "--pr", "123"]
    ]) {
      const result = run(args, repository);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /requires dashboard-owned gate execution/);
    }
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("direct run and validate cannot bypass production database job-bound proof", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-production-"));
  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const path = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(path, "utf8"));
    profile.browserAutomation.mode = "api";
    for (const approved of [true, false]) {
      profile.browserAutomation.apiAuthentication = { productionDatabaseReadOnly: approved };
      profile.browserAutomation.testSynthesis.defaultDataSource = "production-read-only";
      writeFileSync(path, JSON.stringify(profile));
      for (const args of [
        ["run", repository, "--", "Read the local API."],
        ["validate", repository, "--pr", "123"]
      ]) {
        const result = run(args, repository);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /dashboard-owned, fresh job-bound authentication/u);
      }
    }
    profile.browserAutomation.mode = "browser";
    profile.browserAutomation.apiAuthentication.productionDatabaseReadOnly = true;
    writeFileSync(path, JSON.stringify(profile));
    const authentication = run(["authenticate", repository, "--yes"], repository);
    assert.equal(authentication.status, 1);
    assert.match(authentication.stderr, /not ordinary portal UI authentication/u);
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("Agency backend-first guidance requires both environment and effective read-only source", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "agency.cmd" : "agency"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\nmore\r\n"
        : "#!/bin/sh\ncat\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }
    const environment = {
      PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
    };

    const profilePath = join(
      repository,
      ".github",
      "fixlab",
      "repository-profile.json"
    );
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.browserAutomation.testSynthesis.devReadOnly = false;
    writeFileSync(profilePath, JSON.stringify(profile));
    const selectedWithoutReadOnly = run(
      [
        "run",
        repository,
        "--environment",
        "development",
        "--",
        "repair",
        "the",
        "defect"
      ],
      repository,
      environment
    );
    assert.equal(selectedWithoutReadOnly.status, 0);
    assert.match(
      selectedWithoutReadOnly.stdout,
      /Use development as the user-selected validation environment/
    );
    assert.doesNotMatch(
      selectedWithoutReadOnly.stdout,
      /primary business-data source/
    );

    profile.browserAutomation.testSynthesis.defaultDataSource =
      "non-production-read-only";
    writeFileSync(profilePath, JSON.stringify(profile));
    const readOnlyWithoutSelection = run(
      ["run", repository, "--", "repair", "the", "defect"],
      repository,
      environment
    );
    assert.equal(readOnlyWithoutSelection.status, 0);
    assert.doesNotMatch(
      readOnlyWithoutSelection.stdout,
      /primary business-data source/
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("run launches the FixLab plugin directly through Copilot", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const profilePath = join(repository, ".github", "fixlab", "repository-profile.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    profile.pullRequests.reviewTeams = ["@example-org/review-team"];
    writeFileSync(profilePath, JSON.stringify(profile));
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "copilot.cmd" : "copilot"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho ARGS:%*\r\nmore\r\n"
        : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const result = run(
      [
        "run",
        repository,
        "--runtime",
        "copilot",
        "--",
        "repair",
        "the",
        "defect"
      ],
      repository,
      {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      }
    );

    assert.equal(result.status, 0);
    assert.match(
      unquotedRuntimeArguments(result.stdout),
      /--plugin-dir [^\r\n]+ --agent fixlab:fixlab/
    );
    assert.match(result.stdout, /--autopilot/);
    assert.match(result.stdout, /PR team approval:/);
    assert.match(result.stdout, /Reviewed team identities: \["@example-org\/review-team"\]/);
    assert.match(result.stdout, /transient validation artifacts/);
    assert.match(result.stdout, /authorized DRAFT pull request now/);
    assert.match(result.stdout, /read back provider isDraft=true before reporting publication passed/);
    assert.match(result.stdout, /Marking ready requires a separate reviewed decision/);
    assert.doesNotMatch(result.stdout, /gh pr ready|az repos pr update/);
    assert.match(result.stdout, /\*\.auth\.spec\.ts/);
    assert.match(result.stdout, /Request: repair the defect/);
    assert.doesNotMatch(result.stdout, /--interactive repair the defect/);
    const validation = run(
      ["validate", repository, "--pr", "123", "--runtime", "copilot"],
      repository,
      { PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` }
    );
    assert.equal(validation.status, 0);
    assert.match(validation.stdout, /Do not publish a pull request or change its draft status in read-only mode/);
    assert.doesNotMatch(validation.stdout, /PR team approval:|Reviewed team identities:/);
    assert.doesNotMatch(validation.stdout, /gh pr ready|az repos pr update/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("run selects HydraFusion through Copilot CLI arguments or environment", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");
  const environment = {
    PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
  };

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "copilot.cmd" : "copilot"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho ARGS:%*\r\nmore\r\n"
        : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const explicit = run(
      [
        "run",
        repository,
        "--runtime",
        "copilot",
        "--model",
        "hydrafusion",
        "--",
        "validate",
        "the",
        "change"
      ],
      repository,
      environment
    );
    assert.equal(explicit.status, 0);
    assert.match(unquotedRuntimeArguments(explicit.stdout), /--experimental --model hydrafusion/);

    const fromEnvironment = run(
      [
        "run",
        repository,
        "--runtime",
        "copilot",
        "--",
        "validate",
        "the",
        "change"
      ],
      repository,
      { ...environment, FIXLAB_MODEL: "hydrafusion" }
    );
    assert.equal(fromEnvironment.status, 0);
    assert.match(
      unquotedRuntimeArguments(fromEnvironment.stdout),
      /--experimental --model hydrafusion/
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("run without a request preserves interactive Agency mode", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "agency.cmd" : "agency"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho ARGS:%*\r\nmore\r\n"
        : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const result = run(
      ["run", repository],
      repository,
      {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      },
      "interactive input\n"
    );

    assert.equal(result.status, 0);
    assert.match(
      unquotedRuntimeArguments(result.stdout),
      /--plugin-dir [^\r\n]+ --agent fixlab:fixlab/
    );
    assert.doesNotMatch(result.stdout, /--interactive/);
    assert.match(result.stdout, /interactive input/);

    const directResult = run(
      [repository],
      repository,
      {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      },
      "direct interactive input\n"
    );

    assert.equal(directResult.status, 0);
    assert.match(
      unquotedRuntimeArguments(directResult.stdout),
      /--plugin-dir [^\r\n]+ --agent fixlab:fixlab/
    );
    assert.doesNotMatch(directResult.stdout, /--interactive/);
    assert.match(directResult.stdout, /direct interactive input/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("run without a request keeps Agency guidance interactive", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "agency.cmd" : "agency"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho ARGS:%*\r\n"
        : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const result = run(
      ["run", repository, "--environment", "development"],
      repository,
      {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--interactive/);
    assert.ok(result.stdout.length < 8000, "interactive startup must stay below the Windows command-line limit");
    assert.doesNotMatch(result.stdout, /Reusable PR learning:/);
    assert.doesNotMatch(result.stdout, /Prompted draft handoff:|Automatic live validation:|Work-item validation evidence:/);
    assert.doesNotMatch(result.stdout, /--session-id/);
    assert.doesNotMatch(result.stdout, /--no-ask-user/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("run without a request keeps Copilot environment guidance interactive", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));
  const executableDirectory = join(repository, "bin");

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    mkdirSync(executableDirectory);
    const executable = join(
      executableDirectory,
      process.platform === "win32" ? "copilot.cmd" : "copilot"
    );
    writeFileSync(
      executable,
      process.platform === "win32"
        ? "@echo off\r\necho ARGS:%*\r\nmore\r\n"
        : "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n"
    );
    if (process.platform !== "win32") {
      chmodSync(executable, 0o755);
    }

    const result = run(
      [
        "run",
        repository,
        "--runtime",
        "copilot",
        "--environment",
        "development"
      ],
      repository,
      {
        PATH: `${executableDirectory}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`
      },
      "inherited-standard-input\n"
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--interactive/);
    assert.ok(result.stdout.length < 8000, "interactive startup must stay below the Windows command-line limit");
    assert.doesNotMatch(result.stdout, /Reusable PR learning:/);
    assert.doesNotMatch(result.stdout, /Prompted draft handoff:|Automatic live validation:|Work-item validation evidence:/);
    assert.match(
      result.stdout,
      /Use development as the user-selected validation environment/
    );
    assert.match(result.stdout, /authorized DRAFT pull request now/);
    assert.match(result.stdout, /Broader local unit tests are optional and are not automatically requested/);
    assert.match(result.stdout, /Optional builds are not automatically requested/);
    assert.match(result.stdout, /Leave their status not run\/pending/);
    assert.doesNotMatch(result.stdout, /READY-FOR-REVIEW|After creating the PR, run the broader local unit-test/);
    assert.doesNotMatch(result.stdout, /delivery policy[^:\r\n]*:\r?\n/);
    assert.doesNotMatch(result.stdout, /--session-id/);
    assert.doesNotMatch(result.stdout, /--no-ask-user/);
    assert.doesNotMatch(result.stdout, /--autopilot/);
    assert.match(result.stdout, /inherited-standard-input/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("runtime selection rejects unsupported values", () => {
  const result = run(
    ["run", "--runtime", "unknown", "--", "validate"],
    process.cwd()
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /runtime must be one of: agency, copilot/);
});

test("model selection requires Copilot and rejects shell metacharacters", () => {
  const agency = run(
    ["run", "--model", "hydrafusion", "--", "validate"],
    process.cwd()
  );
  assert.equal(agency.status, 1);
  assert.match(agency.stderr, /model selection requires the copilot runtime/);

  const unsafe = run(
    [
      "run",
      "--runtime",
      "copilot",
      "--model",
      "hydrafusion&whoami",
      "--",
      "validate"
    ],
    process.cwd()
  );
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /model must be/);
});

test("run rejects an environment outside the repository profile", () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-cli-"));

  try {
    assert.equal(run(["init", repository], repository).status, 0);
    const result = run(
      ["run", repository, "--environment", "production", "--", "validate"],
      repository
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /non-production environment/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});
