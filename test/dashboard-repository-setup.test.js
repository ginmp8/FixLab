import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { assignedJobWorktree, needsJobWorktree, prepareJobWorktree, restoreJobWorktree } from "../dashboard/job-worktree.js";
import { createExecutorLease } from "../dashboard/executor-lease.js";
import { executeVersionedTicketAgent } from "../dashboard/ticket-automation.js";
import { resolveEvidenceRoot } from "../bin/structured-command.js";
import { applyWorktreeSetup, browserConfigurationErrors, planWorktreeSetup, SETUP_PROFILE_PATH } from "../dashboard/repository-setup.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "fixlab-worktree-setup-"));
  const source = join(root, "source");
  const repository = join(root, "worktree");
  mkdirSync(source);
  const git = (...args) => {
    const result = spawnSync("git", ["-C", source, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet");
  writeFileSync(join(source, "tracked.txt"), "fixture");
  git("add", "tracked.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture");
  git("worktree", "add", "--quiet", "--detach", repository);
  mkdirSync(join(source, ".github", "fixlab"), { recursive: true });
  mkdirSync(join(source, "frontend"));
  const profile = {
    browserAutomation: { workingDirectory: "frontend", testCommand: "playwright test --config=playwright.local.ts" },
    worktreeSetup: { files: ["frontend/playwright.local.ts"] }
  };
  writeFileSync(join(source, SETUP_PROFILE_PATH), JSON.stringify(profile));
  writeFileSync(join(source, "frontend", "playwright.local.ts"), "export default {};");
  return { root, source, repository, profile, git };
}

test("ticket snapshots use the selected commit and keep older investigations pinned", () => {
  const f = fixture();
  try {
    applyWorktreeSetup(planWorktreeSetup(f));
    writeFileSync(join(f.repository, "tracked.txt"), "preserve watcher edits");
    writeFileSync(join(f.source, "tracked.txt"), "new target revision");
    f.git("add", "tracked.txt");
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "new target");
    const selected = f.git("rev-parse", "HEAD");
    const first = prepareJobWorktree({ repository: f.repository, jobId: randomUUID(), baseCommit: selected });
    assert.equal(first.baseCommit, selected);
    assert.equal(readFileSync(join(first.repository, "tracked.txt"), "utf8"), "new target revision");
    writeFileSync(join(f.source, "tracked.txt"), "next ticket revision");
    f.git("add", "tracked.txt");
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "next target");
    const next = f.git("rev-parse", "HEAD");
    const second = prepareJobWorktree({ repository: f.repository, jobId: randomUUID(), baseCommit: next });
    assert.equal(second.baseCommit, next);
    assert.equal(readFileSync(join(second.repository, "tracked.txt"), "utf8"), "next ticket revision");
    assert.equal(readFileSync(join(first.repository, "tracked.txt"), "utf8"), "new target revision");
    assert.equal(readFileSync(join(f.repository, "tracked.txt"), "utf8"), "preserve watcher edits");
    assert.throws(() => prepareJobWorktree({
      repository: f.repository, jobId: first.jobId, baseCommit: next
    }), /commit|revision/u);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("detached editing jobs automatically receive a reusable owned checkout without changing the source", () => {
  const f = fixture();
  try {
    applyWorktreeSetup(planWorktreeSetup(f));
    const jobId = randomUUID();
    assert.equal(needsJobWorktree(f.repository, f.profile, "fix-and-validate"), true);
    assert.equal(needsJobWorktree(f.repository, f.profile, "playwright-only"), false);
    assert.equal(needsJobWorktree(f.repository, { worktreeSetup: { mode: "shared" } }, "fix-and-validate"), false);
    writeFileSync(join(f.repository, "tracked.txt"), "preserve unrelated source edits");
    const workspace = prepareJobWorktree({ repository: f.repository, jobId });
    assert.notEqual(workspace.repository, f.repository);
    assert.equal(readFileSync(join(f.repository, "tracked.txt"), "utf8"), "preserve unrelated source edits");
    assert.equal(readFileSync(join(workspace.repository, "tracked.txt"), "utf8"), "fixture");
    assert.deepEqual(JSON.parse(readFileSync(join(workspace.repository, SETUP_PROFILE_PATH))), f.profile);
    writeFileSync(join(workspace.repository, "tracked.txt"), "retained job changes");
    assert.deepEqual(prepareJobWorktree({ repository: f.repository, jobId }), workspace);
    assert.deepEqual(assignedJobWorktree({ repository: workspace.repository, jobId }), workspace);
    assert.equal(assignedJobWorktree({ repository: f.repository, jobId }), null);
    assert.equal(readFileSync(join(workspace.repository, "tracked.txt"), "utf8"), "retained job changes");
    writeFileSync(join(f.repository, SETUP_PROFILE_PATH), '{"changed":true}');
    assert.throws(() => prepareJobWorktree({ repository: f.repository, jobId }), /configuration changed/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("fresh isolated jobs fetch their configured base, preserve files, and never refresh saved or pinned jobs", () => {
  const f = fixture();
  try {
    const publisher = join(f.root, "publisher");
    const cloned = spawnSync("git", ["clone", "--quiet", "--no-hardlinks", f.source, publisher], {
      encoding: "utf8", windowsHide: true
    });
    assert.equal(cloned.status, 0, cloned.stderr);
    const publish = (...args) => {
      const result = spawnSync("git", ["-C", publisher, ...args], { encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    publish("switch", "--quiet", "-c", "release/next");
    const advance = value => {
      writeFileSync(join(publisher, "tracked.txt"), value);
      publish("add", "tracked.txt");
      publish("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "commit", "--quiet", "-m", value);
      return publish("rev-parse", "HEAD");
    };
    f.git("remote", "add", "upstream", publisher);
    f.profile.worktreeSetup = { ...f.profile.worktreeSetup, mode: "isolated",
      remote: "upstream", baseBranch: "release/next" };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const sourceHead = f.git("rev-parse", "HEAD");
    writeFileSync(join(f.source, "tracked.txt"), "preserve staged changes");
    f.git("add", "tracked.txt");
    writeFileSync(join(f.source, "tracked.txt"), "preserve unstaged changes");
    writeFileSync(join(f.source, "notes.txt"), "preserve untracked files");
    writeFileSync(join(f.source, ".git", "info", "exclude"), "private.tmp\n");
    writeFileSync(join(f.source, "private.tmp"), "preserve ignored files");
    const sourceStatus = f.git("status", "--porcelain");
    const firstCommit = advance("first remote base");
    const first = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    assert.equal(first.baseCommit, firstCommit);
    assert.equal(readFileSync(join(first.repository, "tracked.txt"), "utf8"), "first remote base");
    assert.equal(existsSync(join(first.repository, "notes.txt")), false);
    assert.equal(existsSync(join(first.repository, "private.tmp")), false);
    writeFileSync(join(first.repository, "tracked.txt"), "preserve previous job changes");
    const secondCommit = advance("second remote base");
    const second = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    assert.equal(second.baseCommit, secondCommit);
    assert.equal(readFileSync(join(second.repository, "tracked.txt"), "utf8"), "second remote base");
    f.git("remote", "set-url", "upstream", join(f.root, "missing-remote"));
    assert.deepEqual(prepareJobWorktree({ repository: f.source, jobId: first.jobId }), first);
    assert.equal(readFileSync(join(first.repository, "tracked.txt"), "utf8"), "preserve previous job changes");
    const failedJob = randomUUID();
    assert.throws(() => prepareJobWorktree({ repository: f.source, jobId: failedJob }),
      /preparation failed.*Existing work was not reset or removed/su);
    assert.equal(existsSync(join(f.source, ".git", "fixlab", "job-worktrees", `${failedJob}.json`)), false);
    const pinned = prepareJobWorktree({ repository: f.source, jobId: randomUUID(), baseCommit: sourceHead });
    assert.equal(pinned.baseCommit, sourceHead);
    assert.equal(f.git("rev-parse", "HEAD"), sourceHead);
    assert.equal(f.git("status", "--porcelain"), sourceStatus);
    assert.equal(f.git("show", ":tracked.txt"), "preserve staged changes");
    assert.equal(readFileSync(join(f.source, "tracked.txt"), "utf8"), "preserve unstaged changes");
    assert.equal(readFileSync(join(f.source, "notes.txt"), "utf8"), "preserve untracked files");
    assert.equal(readFileSync(join(f.source, "private.tmp"), "utf8"), "preserve ignored files");
    assert.equal(f.git("for-each-ref", "--format=%(refname)", "refs/remotes/upstream"), "");
    assert.equal(existsSync(join(f.source, ".git", "FETCH_HEAD")), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("isolated base configuration rejects invalid branches and remote arguments before creating receipts", () => {
  const f = fixture();
  try {
    for (const invalid of [
      { remote: "--upload-pack=invalid", baseBranch: "main" },
      { remote: "origin", baseBranch: "-invalid" },
      { remote: "origin", baseBranch: "main.lock" },
      { remote: "origin", baseBranch: "../outside" }
    ]) {
      f.profile.worktreeSetup = { ...f.profile.worktreeSetup, mode: "isolated", ...invalid };
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
      const jobId = randomUUID();
      assert.throws(() => prepareJobWorktree({ repository: f.source, jobId }));
      assert.equal(existsSync(join(f.source, ".git", "fixlab", "job-worktrees", `${jobId}.json`)), false);
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("owned checkout recovery retains verified configuration when only watcher diagnostics change", () => {
  const f = fixture();
  try {
    const jobId = randomUUID();
    const workspace = prepareJobWorktree({ repository: f.source, jobId });
    const receiptPath = join(f.source, ".git", "fixlab", "job-worktrees", `${jobId}.json`);
    const receipt = readFileSync(receiptPath);
    writeFileSync(join(workspace.repository, "tracked.txt"), "preserve this job's changes");
    const changed = { ...f.profile, analysis: { productionReadOnlyEvidence: [{
      id: "incident-records", kind: "cosmos", environment: "production", readOnly: true,
      workItemId: 42, correlationId: "incident-42", helper: ".github/fixlab/incident.mjs",
      revision: "a".repeat(64)
    }] } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(changed));
    const recovered = prepareJobWorktree({ repository: f.source, jobId });
    assert.equal(recovered.profileSource, "saved-checkout");
    assert.equal(recovered.repository, workspace.repository);
    assert.equal(recovered.branch, workspace.branch);
    assert.ok(readFileSync(receiptPath).equals(receipt));
    assert.deepEqual(JSON.parse(readFileSync(join(workspace.repository, SETUP_PROFILE_PATH))), f.profile);
    assert.equal(readFileSync(join(workspace.repository, "tracked.txt"), "utf8"), "preserve this job's changes");
    assert.deepEqual(assignedJobWorktree({ repository: workspace.repository, jobId }), recovered);
    assert.throws(() => planWorktreeSetup({ source: f.source, repository: workspace.repository,
      preserveProfileRevision: "0".repeat(64) }), /saved worktree profile changed/);
    const setup = planWorktreeSetup({ source: f.source, repository: workspace.repository,
      preserveProfileRevision: workspace.profileRevision });
    assert.deepEqual(setup.profile, f.profile);
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({ ...changed, changed: true }));
    assert.throws(() => applyWorktreeSetup(setup), /changed after planning/);
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(changed));
    writeFileSync(join(workspace.repository, "frontend", "playwright.local.ts"), "preserve customized setup");
    assert.throws(() => prepareJobWorktree({ repository: f.source, jobId }), /merge it manually/);
    writeFileSync(join(workspace.repository, "frontend", "playwright.local.ts"), "export default {};");
    writeFileSync(join(workspace.repository, SETUP_PROFILE_PATH), JSON.stringify({ ...f.profile, changed: true }));
    assert.throws(() => prepareJobWorktree({ repository: f.source, jobId }), /configuration changed/);
    writeFileSync(join(workspace.repository, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({
      ...changed, browserAutomation: { ...changed.browserAutomation, dataSafety: { productionAllowed: true } }
    }));
    assert.throws(() => prepareJobWorktree({ repository: f.source, jobId }), /configuration changed/);
    assert.ok(readFileSync(receiptPath).equals(receipt));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("owned checkout onboarding runs declared setup and reports a failed restore without claiming readiness", async () => {
  const f = fixture();
  try {
    f.profile.validation = { commands: { backendRestore: "node restore-fixture.cjs" } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    const packageRoot = join(f.root, "helper");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    const cli = join(packageRoot, "bin", "fixlab.js");
    writeFileSync(cli, "if (process.argv[2] !== 'onboard' || !process.argv.includes('--from') || !process.argv.includes('--yes') || process.argv.includes('--authenticate')) process.exit(8); console.log('fixture restore');");
    const output = [];
    assert.equal((await restoreJobWorktree({ workspace, packageRoot, runtime: "copilot",
      onOutput: text => output.push(text) })).ready, true);
    assert.match(output.join(""), /fixture restore/);
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({
      ...f.profile, analysis: { productionReadOnlyEvidence: [] }
    }));
    const recovered = prepareJobWorktree({ repository: f.source, jobId: workspace.jobId });
    writeFileSync(cli, "if (process.argv.includes('--from') || !process.argv.includes('--yes')) process.exit(8); console.log('saved configuration restore');");
    assert.equal((await restoreJobWorktree({ workspace: recovered, packageRoot, runtime: "copilot",
      onOutput: text => output.push(text) })).ready, true);
    assert.match(output.join(""), /retaining.*verified.*configuration/);
    writeFileSync(cli, `
      if (process.argv[2] !== 'prepare' || !process.argv.includes('--yes') ||
          process.argv.includes('--from') || process.argv.includes('--authenticate') ||
          process.argv.includes('--start-dashboard')) process.exit(8);
      const fs = require('node:fs');
      fs.mkdirSync('obj', { recursive: true });
      fs.writeFileSync(require('node:path').join('obj', 'project.assets.json'), 'restored');
    `);
    const dependencies = await restoreJobWorktree({ workspace, packageRoot, runtime: "copilot", dependenciesOnly: true });
    assert.equal(dependencies.ready, true);
    assert.equal(readFileSync(join(workspace.repository, "obj", "project.assets.json"), "utf8"), "restored");
    writeFileSync(cli, "process.exit(7);");
    const failed = await restoreJobWorktree({ workspace, packageRoot, runtime: "copilot" });
    assert.equal(failed.ready, false);
    assert.match(failed.message, /exited 7.*no check is claimed passed/);
    writeFileSync(cli, "setInterval(() => {}, 1000);");
    const timedOut = await restoreJobWorktree({
      workspace, packageRoot, dependenciesOnly: true, timeoutMs: 1000
    });
    assert.equal(timedOut.ready, false);
    assert.match(timedOut.message, /timed out.*no check is claimed passed/u);
    const cancellation = new AbortController();
    cancellation.abort();
    await assert.rejects(restoreJobWorktree({ workspace, packageRoot, runtime: "copilot",
      signal: cancellation.signal }), { name: "AbortError" });
    writeFileSync(cli, "console.log('fixture running'); setInterval(() => {}, 1000);");
    const running = new AbortController();
    await assert.rejects(restoreJobWorktree({ workspace, packageRoot, runtime: "copilot",
      signal: running.signal, onOutput: text => { if (text.includes("fixture running")) { running.abort(); } }
    }), { name: "AbortError" });
    createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
      .acquire(workspace.jobId).release();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("watcher preparation runs real profile restores before review without copying assets from the source", async () => {
  const f = fixture();
  try {
    f.profile.applications = { backend: { workingDirectory: "." } };
    f.profile.validation = { commands: { backendRestore:
      `node -e "const f=require('node:fs'); const p=require('node:path'); f.mkdirSync('obj',{recursive:true}); f.writeFileSync(p.join('obj','project.assets.json'),'restored'); f.mkdirSync(p.join('node_modules','fixture'),{recursive:true}); f.writeFileSync(p.join('node_modules','fixture','index.js'),'restored dependency');"`
    } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    const packageRoot = fileURLToPath(new URL("../", import.meta.url));
    await assert.rejects(restoreJobWorktree({
      workspace, packageRoot, dependenciesOnly: true, approvedProfile: { ...f.profile, changed: true }
    }), /changed since watcher approval/u);
    await executeVersionedTicketAgent({
      workspace, prompt: "Review synthetic source after its declared restore.",
      prepareWorkspace: assigned => restoreJobWorktree({ workspace: assigned, packageRoot, dependenciesOnly: true }),
      execute: async options => {
        assert.equal(options.mode, "validate-only");
        assert.equal(readFileSync(join(workspace.repository, "obj", "project.assets.json"), "utf8"), "restored");
        assert.equal(readFileSync(join(workspace.repository, "node_modules", "fixture", "index.js"), "utf8"), "restored dependency");
        assert.equal(existsSync(join(f.source, "obj")), false);
        assert.match(options.prompt, /configured dependency restores completed/u);
        return { outcome: "analysis", summary: "Existing source inspected.",
          versionComparison: { latestCommit: workspace.baseCommit, finding: "unknown", evidence: "Synthetic source only." } };
      }
    });
    writeFileSync(join(workspace.repository, SETUP_PROFILE_PATH), `${JSON.stringify(f.profile)} `);
    await assert.rejects(restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true }), /reviewed profile revision/u);
    f.profile.applications.backend.workingDirectory = "..";
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const escaped = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    await assert.rejects(restoreJobWorktree({ workspace: escaped, packageRoot, dependenciesOnly: true }), /without traversal/u);
    f.profile.applications.backend.workingDirectory = ".";
    f.profile.validation.commands.backendRestore =
      `node -e "console.error('NU1301 token=synthetic-secret https://example.invalid/feed'); process.exit(7);"`;
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const failed = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    const prerequisite = await restoreJobWorktree({ workspace: failed, packageRoot, dependenciesOnly: true });
    assert.equal(prerequisite.ready, false);
    assert.match(prerequisite.message, /backend restore failed.*NU1301/u);
    assert.doesNotMatch(prerequisite.message, /synthetic-secret|example\.invalid/u);
    f.profile.validation.commands.backendRestore =
      `node -e "require('node:fs').writeFileSync('tracked.txt','changed by restore');"`;
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const changed = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    await assert.rejects(executeVersionedTicketAgent({
      workspace: changed, prompt: "Do not review modified source.",
      prepareWorkspace: assigned => restoreJobWorktree({ workspace: assigned, packageRoot, dependenciesOnly: true }),
      execute() { assert.fail("Restore-modified source must not enter read-only version review."); }
    }), /changed tracked snapshot files/u);
    assert.equal(readFileSync(join(changed.repository, "tracked.txt"), "utf8"), "changed by restore");
    createExecutorLease(changed.repository, "verified-setup-successor", { worktree: true })
      .acquire(changed.jobId).release();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("dependency preparation rejects added instructions and modified untracked or ignored source before review", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.source, ".gitignore"), "ignored-source/\n");
    f.git("add", ".gitignore");
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "source ignores");
    f.profile.applications = { backend: { workingDirectory: "." } };
    f.profile.validation = { commands: { backendRestore: "node restore-fixture.cjs" } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const packageRoot = join(f.root, "helper");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    const cli = join(packageRoot, "bin", "fixlab.js");
    for (const parts of [["AGENTS.md"], ["ignored-source", "new.js"], ["source", "config.json"], ["obj"]]) {
      const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
      const target = join(workspace.repository, ...parts);
      mkdirSync(dirname(target), { recursive: true });
      if (parts[0] === "source") { writeFileSync(target, "reviewed configuration"); }
      writeFileSync(cli, `const fs = require('node:fs'); const p = require('node:path').join(...${JSON.stringify(parts)});
        fs.mkdirSync(require('node:path').dirname(p), { recursive: true }); fs.writeFileSync(p, 'restore-modified source');`);
      await assert.rejects(executeVersionedTicketAgent({
        workspace, prompt: "Review only the original snapshot.",
        prepareWorkspace: assigned => restoreJobWorktree({ workspace: assigned, packageRoot, dependenciesOnly: true }),
        execute() { assert.fail("Restore-modified instructions or source must not enter read-only review."); }
      }), /changed protected snapshot files/u);
      assert.equal(readFileSync(target, "utf8"), "restore-modified source");
      createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
        .acquire(workspace.jobId).release();
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("dependency preparation blocks missing directories and rejects restore-modified reviewed setup", async () => {
  const f = fixture();
  try {
    const packageRoot = join(f.root, "helper");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    const cli = join(packageRoot, "bin", "fixlab.js");
    f.profile.applications = { backend: { workingDirectory: "missing-backend" } };
    f.profile.validation = { commands: { backendRestore: "node restore-fixture.cjs" } };
    for (const directory of ["missing-backend", "tracked.txt"]) {
      f.profile.applications.backend.workingDirectory = directory;
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
      const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
      writeFileSync(cli, "process.exit(8);");
      const result = await restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true });
      assert.equal(result.ready, false);
      assert.match(result.message, /backend restore directory.*missing|backend restore directory.*not a directory/u);
    }
    f.profile.applications.backend.workingDirectory = ".";
    for (const parts of [[".github", "fixlab", "repository-profile.json"], ["frontend", "playwright.local.ts"]]) {
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
      const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
      writeFileSync(cli, `require('node:fs').writeFileSync(require('node:path').join(...${JSON.stringify(parts)}),'{}');`);
      await assert.rejects(restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true }),
        /reviewed profile|reviewed setup/u);
      assert.equal(readFileSync(join(workspace.repository, ...parts), "utf8"), "{}");
      createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
        .acquire(workspace.jobId).release();
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("dependency preparation force-stops a POSIX restore that ignores graceful termination",
  { skip: process.platform === "win32", timeout: 20000 }, async () => {
    const f = fixture();
    try {
      f.profile.validation = { commands: { backendRestore: "node restore-fixture.cjs" } };
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
      const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
      const packageRoot = join(f.root, "helper");
      mkdirSync(join(packageRoot, "bin"), { recursive: true });
      writeFileSync(join(packageRoot, "bin", "fixlab.js"),
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);");
      const result = await restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true, timeoutMs: 1000 });
      assert.equal(result.ready, false);
      assert.match(result.message, /timed out/u);
      createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
        .acquire(workspace.jobId).release();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

test("each configured dependency restore retains the full per-application timeout", async t => {
  for (const [name, minutes, timeoutMs, expectedDeadline] of [
    ["default allowance", undefined, undefined, 600000],
    ["reviewed profile allowance", 30, undefined, 1800000],
    ["explicit caller override", 30, 9000, 9000]
  ]) {
    await t.test(name, async t => {
      const f = fixture();
      try {
        f.profile.applications = { frontend: { workingDirectory: "." }, backend: { workingDirectory: "." } };
        f.profile.validation = { ...(minutes === undefined ? {} : { dependencyRestoreTimeoutMinutes: minutes }), commands: {
          frontendRestore: "node restore-fixture.cjs",
          backendRestore: "node restore-fixture.cjs",
          browserRestore: "node restore-fixture.cjs"
        } };
        writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
        const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
        const packageRoot = join(f.root, "helper");
        mkdirSync(join(packageRoot, "bin"), { recursive: true });
        writeFileSync(join(packageRoot, "bin", "fixlab.js"), `
          const application = process.argv.find(arg => arg.startsWith('--application='))?.split('=')[1];
          if (!['frontend', 'backend', 'browser'].includes(application)) process.exit(8);
          const fs = require('node:fs');
          fs.mkdirSync('node_modules', {recursive:true});
          fs.writeFileSync(require('node:path').join('node_modules', application), 'restored');
        `);
        const deadlines = [];
        const setTimer = globalThis.setTimeout;
        // Observe the requested deadlines without relying on process startup speed.
        t.mock.method(globalThis, "setTimeout", (callback, milliseconds, ...args) => {
          deadlines.push(milliseconds);
          return setTimer(callback, 60000, ...args);
        });
        const result = await restoreJobWorktree({
          workspace, packageRoot, dependenciesOnly: true, timeoutMs
        });
        assert.equal(result.ready, true, result.message);
        assert.deepEqual(deadlines, [expectedDeadline, expectedDeadline, expectedDeadline]);
        for (const application of ["frontend", "backend", "browser"]) {
          assert.equal(readFileSync(join(workspace.repository, "node_modules", application), "utf8"), "restored");
        }
        createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
          .acquire(workspace.jobId).release();
      } finally { rmSync(f.root, { recursive: true, force: true }); }
    });
  }
});

test("dependency preparation rejects invalid reviewed restore allowances before launching commands", async () => {
  const f = fixture();
  try {
    for (const minutes of [0, 61, 1.5, "30", null]) {
      f.profile.validation = {
        dependencyRestoreTimeoutMinutes: minutes,
        commands: { backendRestore: "node restore-fixture.cjs" }
      };
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
      const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
      await assert.rejects(restoreJobWorktree({
        workspace, packageRoot: f.root, dependenciesOnly: true, approvedProfile: f.profile
      }), /validation\.dependencyRestoreTimeoutMinutes must be an integer from 1 to 60/u);
      createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
        .acquire(workspace.jobId).release();
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a failed frontend restore does not prevent independent backend preparation", async () => {
  const f = fixture();
  try {
    f.profile.applications = { frontend: { workingDirectory: "frontend" }, backend: { workingDirectory: "." } };
    f.profile.validation = { commands: { frontendRestore: "node restore-fixture.cjs", backendRestore: "node restore-fixture.cjs" } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    const packageRoot = join(f.root, "helper");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    writeFileSync(join(packageRoot, "bin", "fixlab.js"), `
      if (process.argv.includes('--application=frontend')) process.exit(7);
      if (!process.argv.includes('--application=backend')) process.exit(8);
      const fs = require('node:fs'); fs.mkdirSync('obj', {recursive:true});
      fs.writeFileSync(require('node:path').join('obj','project.assets.json'),'restored');
    `);
    const result = await restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true });
    assert.equal(result.ready, false);
    assert.match(result.message, /frontend restore.*exited 7.*backend restore.*completed/u);
    assert.equal(readFileSync(join(workspace.repository, "obj", "project.assets.json"), "utf8"), "restored");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("dependency preparation rejects linked evidence and releases ownership on pre-launch failures", async () => {
  const f = fixture();
  try {
    f.profile.validation = { commands: { backendRestore: "node restore-fixture.cjs" } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const packageRoot = join(f.root, "helper");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    writeFileSync(join(packageRoot, "bin", "fixlab.js"), "process.exit(0);");
    for (const linked of [true, false]) {
      const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
      const evidence = resolveEvidenceRoot(workspace.repository);
      mkdirSync(dirname(evidence), { recursive: true });
      if (linked) {
        const outside = join(f.root, "outside-evidence");
        mkdirSync(outside);
        symlinkSync(outside, evidence, process.platform === "win32" ? "junction" : "dir");
        await assert.rejects(restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true }), /symbolic links/u);
      } else {
        mkdirSync(evidence);
        writeFileSync(join(evidence, "cache"), "not a directory");
        await assert.rejects(restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true }), error => {
          assert.equal(error.code, "ENOTDIR");
          assert.notEqual(error.ownedExecutorRunning, true);
          return true;
        });
      }
      createExecutorLease(workspace.repository, "verified-setup-successor", { worktree: true })
        .acquire(workspace.jobId).release();
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("each restore rechecks its directory after earlier restore scripts run", async () => {
  const f = fixture();
  try {
    f.profile.applications = { frontend: { workingDirectory: "." }, backend: { workingDirectory: "backend" } };
    f.profile.validation = { commands: { frontendRestore: "node restore-fixture.cjs", backendRestore: "node restore-fixture.cjs" } };
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    const workspace = prepareJobWorktree({ repository: f.source, jobId: randomUUID() });
    mkdirSync(join(workspace.repository, "backend"));
    const outside = join(f.root, "outside-backend");
    mkdirSync(outside);
    const packageRoot = join(f.root, "helper");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    writeFileSync(join(packageRoot, "bin", "fixlab.js"), `
      const fs=require('node:fs'), path=require('node:path');
      if(process.argv.includes('--application=frontend')){
        fs.rmdirSync('backend');
        fs.symlinkSync(${JSON.stringify(outside)}, 'backend', process.platform==='win32'?'junction':'dir');
      } else {
        fs.writeFileSync(path.join('backend','must-not-execute.txt'),'escaped');
      }
    `);
    await assert.rejects(restoreJobWorktree({ workspace, packageRoot, dependenciesOnly: true }), /symbolic links/u);
    assert.equal(existsSync(join(outside, "must-not-execute.txt")), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("automatic checkout recovery never borrows a different branch or invents job ownership", () => {
  const f = fixture();
  try {
    const jobId = randomUUID();
    const workspace = prepareJobWorktree({ repository: f.source, jobId });
    const changed = spawnSync("git", ["switch", "-c", "unrelated-work"], {
      cwd: workspace.repository, encoding: "utf8", windowsHide: true
    });
    assert.equal(changed.status, 0, changed.stderr);
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({
      ...f.profile, analysis: { productionReadOnlyEvidence: [] }
    }));
    assert.throws(() => prepareJobWorktree({ repository: f.source, jobId }), /owned worktree/);
    assert.throws(() => prepareJobWorktree({ repository: f.source, jobId: "../other" }), /valid job ID/);
    assert.equal(needsJobWorktree(f.source, { worktreeSetup: { mode: "isolated" } }, "fix-and-validate"), true);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("worktree setup is plan-first, explicit, idempotent and configuration-only", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.source, "frontend", "unrelated.txt"), "preserve");
    const plan = planWorktreeSetup(f);
    assert.equal(existsSync(join(f.repository, SETUP_PROFILE_PATH)), false);
    applyWorktreeSetup(plan);
    assert.deepEqual(JSON.parse(readFileSync(join(f.repository, SETUP_PROFILE_PATH))), f.profile);
    assert.equal(readFileSync(join(f.repository, "frontend", "playwright.local.ts"), "utf8"), "export default {};");
    assert.equal(existsSync(join(f.repository, "frontend", "unrelated.txt")), false);
    assert.deepEqual(browserConfigurationErrors(f.profile, f.repository), []);
    applyWorktreeSetup(planWorktreeSetup(f));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("worktree setup preserves customized configuration and checks every file before writing", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.repository, "frontend"));
    writeFileSync(join(f.repository, "frontend", "playwright.local.ts"), "customized");
    assert.throws(() => planWorktreeSetup(f), /merge it manually/);
    assert.equal(existsSync(join(f.repository, SETUP_PROFILE_PATH)), false);
    assert.equal(readFileSync(join(f.repository, "frontend", "playwright.local.ts"), "utf8"), "customized");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("worktree setup can replace only an unchanged generated template", () => {
  const f = fixture();
  try {
    const templatePath = join(f.root, "template.json");
    writeFileSync(templatePath, '{"example":true}');
    mkdirSync(join(f.repository, ".github", "fixlab"), { recursive: true });
    writeFileSync(join(f.repository, SETUP_PROFILE_PATH), '{"example":true}');
    applyWorktreeSetup(planWorktreeSetup({ ...f, templatePath }));
    assert.deepEqual(JSON.parse(readFileSync(join(f.repository, SETUP_PROFILE_PATH))), f.profile);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("worktree setup refuses changed plans, unrelated repositories and sensitive paths", () => {
  const f = fixture();
  try {
    const plan = planWorktreeSetup(f);
    writeFileSync(join(f.source, "frontend", "playwright.local.ts"), "changed");
    assert.throws(() => applyWorktreeSetup(plan), /changed after planning/);
    assert.equal(existsSync(join(f.repository, SETUP_PROFILE_PATH)), false);
    assert.throws(() => planWorktreeSetup({ ...f, repository: f.root }), /same Git repository/);
    for (const name of ["../outside.ts", "C:\\outside.ts", ".env", ".npmrc", "frontend/.auth/user.json", "frontend/.edge-profile/Default/Cookies", "frontend/node_modules/tool.js", "certificate.pem"]) {
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({ worktreeSetup: { files: [name] } }));
      assert.throws(() => planWorktreeSetup(f), /must not copy|repository-relative/);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("worktree setup and browser configuration refuse symlink escapes", () => {
  const f = fixture();
  try {
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "config.ts"), "outside");
    symlinkSync(outside, join(f.source, "escape"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({ worktreeSetup: { files: ["escape/config.ts"] } }));
    assert.throws(() => planWorktreeSetup(f), /symbolic links/);
    assert.match(browserConfigurationErrors({
      browserAutomation: { workingDirectory: ".", testCommand: "playwright test --config=escape/config.ts" }
    }, f.source)[0], /symbolic links/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("browser configuration preflight names the missing prerequisite instead of skipping it", () => {
  const root = mkdtempSync(join(tmpdir(), "fixlab-browser-config-"));
  try {
    const profile = { browserAutomation: { workingDirectory: ".", testCommand: 'playwright test --config "missing config.ts"' } };
    assert.match(browserConfigurationErrors(profile, root)[0], /missing config.ts.*worktreeSetup.files/);
    assert.deepEqual(browserConfigurationErrors({ browserAutomation: { testCommand: "npm run test:e2e" } }, root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worktree planning blocks omitted browser configuration and invalid file declarations", () => {
  const f = fixture();
  try {
    delete f.profile.worktreeSetup;
    writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify(f.profile));
    assert.throws(() => planWorktreeSetup(f), /configuration is missing.*worktreeSetup.files/);
    assert.equal(existsSync(join(f.repository, SETUP_PROFILE_PATH)), false);
    for (const worktreeSetup of [null, [], { files: null }, { files: "config.ts" }, { files: [1] }]) {
      writeFileSync(join(f.source, SETUP_PROFILE_PATH), JSON.stringify({ worktreeSetup }));
      assert.throws(() => planWorktreeSetup(f), /worktreeSetup/);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
