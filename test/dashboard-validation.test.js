import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ValidationSession, validationGates, defaultValidationIntent } from "../dashboard/validation-gates.js";
import { repositoryState, reusableValidationCommand } from "../bin/structured-command.js";
import { createCacheContext } from "../dashboard/server.js";

function git(repository, args) {
  const result = spawnSync("git", args, { cwd: repository, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function fixture() {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-gates-"));
  mkdirSync(join(repository, ".github", "fixlab"), { recursive: true });
  const profile = {
    validation: {
      gates: [{
        id: "tests",
        command: process.execPath,
        args: ["-e", "console.log('# tests 1');console.log('# pass 1')"],
        workingDirectory: ".",
        timeoutSeconds: 30
      }]
    }
  };
  writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify(profile));
  writeFileSync(join(repository, "source.txt"), "initial");
  git(repository, ["init", "--quiet"]);
  git(repository, ["add", "."]);
  git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "fixture"]);
  return { repository, profile };
}

function apiFixture() {
  const { repository, profile } = fixture();
  profile.validation.gates.push({
    id: "frontend-tests",
    command: process.execPath,
    args: ["-e", "process.exit(23)"],
    workingDirectory: ".",
    timeoutSeconds: 30
  });
  profile.validation.apiOnly = {
    baseRef: "validation-base",
    paths: ["api"],
    fullValidationPaths: ["api/Contracts"],
    gateIds: ["tests"]
  };
  mkdirSync(join(repository, "api", "Contracts"), { recursive: true });
  mkdirSync(join(repository, "web"));
  writeFileSync(join(repository, "api", "service.cs"), "initial");
  writeFileSync(join(repository, "api", "Contracts", "response.cs"), "initial");
  writeFileSync(join(repository, "web", "view.ts"), "initial");
  writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify(profile));
  git(repository, ["add", "."]);
  git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "API policy"]);
  git(repository, ["branch", "validation-base"]);
  return { repository, profile };
}

function stagedFixture() {
  const { repository, profile } = fixture();
  profile.environments = ["dev"];
  profile.browserAutomation = {
    workingDirectory: ".",
    validationPhases: { syntheticScript: "test:synthetic", businessWriteScript: "test:business" },
    testSynthesis: { enabled: true, defaultDataSource: "non-production-approved", mutationMode: "approved-write" },
    dataSafety: { productionAllowed: false, devWrite: {
      allowAll: true, origins: ["https://api.dev.example.test"],
      scope: "api://fixture/write", sessionHelper: "session.mjs"
    } }
  };
  writeFileSync(join(repository, ".gitignore"), "session.mjs\n");
  writeFileSync(join(repository, "session.mjs"), "throw new Error('Runner policy must not authenticate');");
  writeFileSync(join(repository, "package.json"), JSON.stringify({ scripts: {
    "test:synthetic": 'node -e "process.exit(process.env.FIXLAB_LIVE_TEST_PHASE === \'synthetic\' && process.env.FIXLAB_DEV_API_MUTATION_MODE === \'intercepted\' && process.env.FIXLAB_DEV_API_SELECTED_MUTATION_MODE === \'intercepted\' ? 0 : 7)"',
    "test:business": 'node -e "process.exit(process.env.FIXLAB_LIVE_TEST_PHASE === \'business-write\' && process.env.FIXLAB_DEV_API_MUTATION_MODE === \'approved-write\' ? 0 : 9)"'
  } }));
  writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify(profile));
  const environment = { FIXLAB_DEV_API_ENVIRONMENT: "DEV", FIXLAB_DEV_API_MUTATION_MODE: "approved-write",
    FIXLAB_DEV_API_SELECTED_MUTATION_MODE: "" };
  return { repository, profile, environment, execution: {
    environment, explicitTargetEnvironment: true, jobId: "11111111-1111-4111-8111-111111111111"
  } };
}

test("staged DEV commands require real ordered runner results and never replay business writes", async () => {
  const { repository, profile, execution } = stagedFixture();
  try {
    const session = new ValidationSession(repository, profile, "playwright-only", { advisory: true });
    assert.deepEqual(session.gates.map(gate => gate.id), ["live-synthetic", "live-business-write"]);
    assert.equal(session.summary().fullValidationPassed, false);
    await assert.rejects(session.run("live-business-write", repository, profile, {
      ...execution, spawn() { assert.fail("Blocked writes must not start a child process"); }
    }), /fresh successful synthetic/);
    assert.equal(session.summary().gates[1].status, "blocked");
    const synthetic = await session.run("live-synthetic", repository, profile, execution);
    assert.equal(synthetic.status, 0, synthetic.summary);
    assert.equal(session.summary().fullValidationPassed, false);
    let recorded = false;
    const written = await session.run("live-business-write", repository, profile, {
      ...execution, onBusinessWriteStart() {
        assert.equal(session.executedGates().gates.find(gate => gate.id === "live-business-write").status, "running");
        recorded = true;
      }
    });
    assert.equal(written.status, 0, written.summary);
    assert.equal(recorded, true);
    assert.equal(session.verify().fullValidationPassed, true);
    await assert.rejects(session.run("live-business-write", repository, profile, {
      ...execution, spawn() { assert.fail("A completed business command must not be replayed"); }
    }), /already attempted/);
    assert.equal(session.summary().gates[1].status, "passed");
    writeFileSync(join(repository, "session.mjs"), "// Changed ignored helper");
    assert.ok(session.verify().gates.every(gate => gate.status === "stale"));
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("staged gate execution cannot infer explicit DEV from the effective environment or synthetic proof", async () => {
  const { repository, profile, environment } = stagedFixture();
  try {
    const session = new ValidationSession(repository, profile, "playwright-only");
    const synthetic = await session.run("live-synthetic", repository, profile, {
      environment, explicitTargetEnvironment: true
    });
    assert.equal(synthetic.status, 0, synthetic.summary);
    for (const explicitTargetEnvironment of [false, undefined]) {
      for (const gate of ["live-business-write", "live-synthetic"]) {
        await assert.rejects(session.run(gate, repository, profile, {
          environment, explicitTargetEnvironment,
          spawn() { assert.fail("An inferred environment must not dispatch a staged command."); }
        }), /explicit DEV/u);
      }
    }
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("staged browser gates use a private job channel and revoke it after every outcome", async (t) => {
  for (const outcome of ["passed", "failed", "cancelled"]) {
    await t.test(outcome, async () => {
      const { repository, profile, execution } = stagedFixture();
      const names = ["URL", "KEY", "JOB", "ENV", "HELPER", "METHODS"].map(name => `FIXLAB_BROWSER_POST_${name}`);
      const before = names.map(name => process.env[name]);
      try {
        writeFileSync(join(repository, "session.mjs"),
          'export async function withApiToken(options, run) { await run("synthetic-value"); }\n');
        writeFileSync(join(repository, "browser-journey.mjs"), `
import assert from "node:assert/strict";
const { forwardApprovedBrowserPost } = await import(process.env.FIXLAB_BROWSER_POST_HELPER);
assert.equal(process.env.FIXLAB_BROWSER_POST_JOB, "11111111-1111-4111-8111-111111111111");
let fulfilled = false;
await forwardApprovedBrowserPost({
  request: () => ({
    method: () => "POST", url: () => "https://api.dev.example.test/items",
    headers: () => ({ "content-type": "application/json" }),
    postData: () => JSON.stringify({ name: "FIXLAB_TEST_001" })
  }),
  async fulfill(reply) {
    assert.equal(reply.status, 201);
    assert.equal(JSON.parse(reply.body.toString()).id, "synthetic-record");
    fulfilled = true;
  },
  async abort() {}
}, { environment: "DEV", purpose: "Verify synthetic item creation" });
assert.equal(fulfilled, true);
console.log("# tests 1"); console.log("# pass 1");
`);
        const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
        pkg.scripts["test:synthetic"] += ' && node -e "if (process.env.FIXLAB_BROWSER_POST_URL || process.env.FIXLAB_BROWSER_POST_KEY) process.exit(8)"';
        pkg.scripts["test:business"] = "node browser-journey.mjs";
        writeFileSync(join(repository, "package.json"), JSON.stringify(pkg));
        const isolatedExecution = { ...execution, environment: {
          ...execution.environment, FIXLAB_BROWSER_POST_URL: "http://127.0.0.1:1/post",
          FIXLAB_BROWSER_POST_KEY: "0".repeat(64),
          FIXLAB_BROWSER_POST_JOB: "22222222-2222-4222-8222-222222222222"
        } };
        const session = new ValidationSession(repository, profile, "playwright-only");
        const synthetic = await session.run("live-synthetic", repository, profile, isolatedExecution);
        assert.equal(synthetic.status, 0, synthetic.summary);
        let recorded = false;
        let requests = 0;
        let signal;
        const result = await session.run("live-business-write", repository, profile, {
          ...isolatedExecution,
          onBusinessWriteStart() { recorded = true; },
          async request(target, options) {
            assert.equal(recorded, true);
            assert.deepEqual(names.map(name => process.env[name]), before);
            assert.equal(target, "https://api.dev.example.test/items");
            assert.equal(options.method, "POST");
            assert.equal(options.headers.Authorization, "Bearer synthetic-value");
            assert.equal(options.redirect, "manual");
            requests++;
            signal = options.signal;
            if (outcome === "cancelled") {
              session.cancel();
              throw new Error("Synthetic cancelled request");
            }
            return new Response('{"id":"synthetic-record"}', {
              status: outcome === "failed" ? 500 : 201,
              headers: { "content-type": "application/json" }
            });
          }
        });
        assert.equal(result.status === 0, outcome === "passed", result.summary);
        assert.equal(session.summary().gates.find(gate => gate.id === "live-business-write").status, outcome);
        assert.equal(requests, 1);
        assert.equal(signal.aborted, true, "The gate must close its private channel after execution.");
        assert.deepEqual(names.map(name => process.env[name]), before);
        await assert.rejects(session.run("live-business-write", repository, profile, execution), /already attempted/u);
      } finally { rmSync(repository, { recursive: true, force: true }); }
    });
  }
});

test("staged business attempts survive recovery and missing history never authorizes a replay", async () => {
  const { repository, profile, execution } = stagedFixture();
  try {
    for (const status of ["running", "passed", "failed", "cancelled", "stale"]) {
      const session = new ValidationSession(repository, profile, "playwright-only", {
        history: { complete: true, gates: [{ id: "live-business-write", status }] }
      });
      await assert.rejects(session.run("live-business-write", repository, profile, {
        ...execution, spawn() { assert.fail("Recovered attempts must never dispatch again"); }
      }), /already attempted/);
    }
    const unknown = new ValidationSession(repository, profile, "playwright-only", { history: null });
    await assert.rejects(unknown.run("live-business-write", repository, profile, execution),
      /history is unavailable/);
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("staged writes reject failed, changed and recovered synthetic proof", async (t) => {
  for (const change of ["failed", "source", "helper", "recovered"]) {
    await t.test(change, async () => {
      const { repository, profile, execution } = stagedFixture();
      try {
        if (change === "failed") {
          const path = join(repository, "package.json");
          const pkg = JSON.parse(readFileSync(path, "utf8"));
          pkg.scripts["test:synthetic"] = 'node -e "process.exit(7)"';
          writeFileSync(path, JSON.stringify(pkg));
        }
        let session = new ValidationSession(repository, profile, "playwright-only");
        const result = await session.run("live-synthetic", repository, profile, execution);
        assert.equal(result.status, change === "failed" ? 7 : 0, result.summary);
        if (change === "source") { writeFileSync(join(repository, "source.txt"), "changed"); }
        if (change === "helper") { writeFileSync(join(repository, "session.mjs"), "// Changed helper revision"); }
        if (change === "recovered") {
          session = new ValidationSession(repository, profile, "playwright-only", { history: session.executedGates() });
        }
        await assert.rejects(session.run("live-business-write", repository, profile, {
          ...execution, spawn() { assert.fail("Unverified synthetic proof must not unlock writes"); }
        }), /fresh successful synthetic/);
        assert.equal(session.summary().fullValidationPassed, false);
      } finally { rmSync(repository, { recursive: true, force: true }); }
    });
  }
});

test("staged writes preserve explicit environment, read-only and DEV approval boundaries", async () => {
  const { repository, profile, environment, execution } = stagedFixture();
  try {
    const session = new ValidationSession(repository, profile, "playwright-only");
    const io = { ...execution, spawn() { assert.fail("An unauthorized command must not run"); } };
    await assert.rejects(session.run("live-synthetic", repository, profile, {
      ...io, environment: { ...environment, FIXLAB_DEV_API_ENVIRONMENT: "sit" }
    }), /explicit DEV/);
    for (const selected of ["none", "intercepted"]) {
      await assert.rejects(session.run("live-business-write", repository, profile, {
        ...io, environment: { ...environment, FIXLAB_DEV_API_SELECTED_MUTATION_MODE: selected }
      }), /read-only or intercepted/);
    }
    profile.browserAutomation.dataSafety.devWrite.allowAll = false;
    writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify(profile));
    const noAccess = new ValidationSession(repository, profile, "playwright-only");
    await assert.rejects(noAccess.run("live-business-write", repository, profile, { ...io, environment }),
      /Configure reviewed persistent DEV API access/);
    for (const invalid of [
      { syntheticScript: "test;write", businessWriteScript: "test:business" },
      { syntheticScript: "same", businessWriteScript: "same" },
      { syntheticScript: "test:a", businessWriteScript: "test:b", timeoutSeconds: 0 }
    ]) {
      assert.throws(() => validationGates({ ...profile, browserAutomation: {
        ...profile.browserAutomation, validationPhases: invalid
      } }), /validationPhases|validation gate/);
    }
    assert.throws(() => validationGates({ ...profile, validation: { liveTestsRequired: false } }), /unit-only/);
    assert.throws(() => validationGates({ ...profile,
      browserAutomation: { ...profile.browserAutomation, mode: "api" } }), /API-only/);
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

function automaticFixture() {
  const { repository, profile } = apiFixture();
  delete profile.validation.apiOnly;
  profile.components = [
    { name: "backend", paths: ["api"], testPatterns: ["api-tests/**/*.cs"] },
    { name: "frontend", paths: ["web"], testPatterns: ["web/**/*.test.ts"] }
  ];
  profile.pullRequests = { defaultTargetBranch: "develop" };
  profile.applications = { frontend: { workingDirectory: "web" }, backend: { workingDirectory: "api" } };
  profile.browserAutomation = { workingDirectory: "web", testSynthesis: { requireScenarioEvidence: false } };
  profile.validation.gates[0].workingDirectory = "api";
  profile.validation.gates[1].workingDirectory = "web";
  profile.validation.gates.push({
    id: "global-check", command: process.execPath, args: ["-e", "process.exit(0)"],
    workingDirectory: ".", timeoutSeconds: 30
  });
  mkdirSync(join(repository, "api-tests"));
  writeFileSync(join(repository, "api-tests", "ServiceTest.cs"), "initial");
  writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify(profile));
  git(repository, ["add", "."]);
  git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "Components"]);
  git(repository, ["update-ref", "refs/remotes/origin/develop", "HEAD"]);
  return { repository, profile };
}

test("component-only profiles automatically select affected gates and application hints", async () => {
  const { repository, profile } = automaticFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "fixed");
    const session = new ValidationSession(repository, profile, "fix-and-validate");
    assert.equal(session.validationIntent, "affected");
    assert.equal(defaultValidationIntent(profile), "affected");
    assert.deepEqual(session.summary().components, ["backend"]);
    assert.deepEqual(session.summary().applications, ["backend"]);
    assert.equal(session.summary().browserApplicable, false);
    assert.deepEqual(session.summary().gates.map((gate) => gate.required), [true, false, true]);
    assert.equal((await session.run("frontend-tests", repository, profile)).outcome, "not-applicable");
    assert.equal((await session.run("tests", repository, profile)).status, 0);
    assert.equal((await session.run("global-check", repository, profile)).status, 0);
    assert.equal(session.verify().status, "passed");
    assert.equal(session.summary().gates[1].status, "not-applicable");
    writeFileSync(join(repository, "web", "view.ts"), "also changed");
    assert.deepEqual(session.verify().components, ["backend", "frontend"]);
    assert.equal(session.summary().browserApplicable, true);
    assert.equal((await session.run("frontend-tests", repository, profile)).status, 23);
    writeFileSync(join(repository, "web", "view.ts"), "initial");
    assert.equal(session.verify().gates[1].required, true);
    assert.equal(session.summary().gates[1].status, "failed");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("automatic selection expands for contract or unknown changes and preserves explicit full, strict and recovered policy", () => {
  const { repository, profile } = automaticFixture();
  try {
    writeFileSync(join(repository, "api-tests", "ServiceTest.cs"), "regression");
    assert.equal(new ValidationSession(repository, profile, "fix-and-validate").summary().scope, "affected");
    for (const options of [{ validationIntent: "full" }, { history: null }, { baseCommit: null }]) {
      assert.equal(new ValidationSession(repository, profile, "fix-and-validate", options).summary().scope, "all");
    }
    for (const path of ["api/Contracts/response.cs", "unclassified.txt", "api/Project.csproj",
      "api/NuGet.Config", "api/packages.config", "api/packages.lock.json", "web/.npmrc"]) {
      writeFileSync(join(repository, path), "changed");
      const summary = new ValidationSession(repository, profile, "fix-and-validate").summary();
      assert.equal(summary.scope, "all", path);
      assert.ok(summary.gates.every((gate) => gate.required), path);
      if (path === "api/Contracts/response.cs") {
        writeFileSync(join(repository, path), "initial");
      } else {
        rmSync(join(repository, path));
      }
    }
    profile.workflow = { mode: "strict" };
    assert.equal(defaultValidationIntent(profile), "full");
    assert.equal(new ValidationSession(repository, profile, "fix-and-validate").summary().scope, "all");
    assert.equal(defaultValidationIntent({ validation: { gates: [] } }, "playwright-only"), "full");
    assert.deepEqual(new ValidationSession(repository, { validation: { gates: [] } }, "playwright-only").gates, []);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only and unit-only live gates never imply browser startup", () => {
  const { repository, profile } = automaticFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "fixed");
    for (const contract of ["api-only", "unit-only"]) {
      const configured = structuredClone(profile);
      if (contract === "api-only") {
        configured.browserAutomation.mode = "api";
        configured.browserAutomation.workingDirectory = "api";
      } else {
        configured.validation.liveTestsRequired = false;
      }
      configured.validation.gates[0].stage = "live-test";
      const applicable = new ValidationSession(repository, configured, "fix-and-validate").summary();
      assert.equal(applicable.scope, "affected");
      assert.equal(applicable.browserApplicable, false, contract);
      assert.equal(applicable.gates[0].required, true);
      configured.validation.gates[0].stage = "review";
      configured.validation.gates[1].stage = "live-test";
      const retained = new ValidationSession(repository, configured, "fix-and-validate", {
        history: { complete: true, gates: [{ id: "frontend-tests", status: "failed", exitCode: 23 }] }
      }).summary();
      assert.equal(retained.browserApplicable, false, contract);
      assert.equal(retained.gates[1].required, true);
      assert.equal(retained.gates[1].status, "failed");
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("automatic selection retains explicit required and live gates outside the changed component", () => {
  const { repository, profile } = automaticFixture();
  try {
    profile.validation.gates[1].required = true;
    profile.validation.gates[1].stage = "live-test";
    writeFileSync(join(repository, "api", "service.cs"), "fixed");
    const session = new ValidationSession(repository, profile, "fix-and-validate", { advisory: true });
    assert.equal(session.summary().gates[1].required, true);
    assert.equal(session.summary().browserApplicable, true);
    profile.validation.apiOnly = {
      baseRef: "origin/develop", paths: ["api"], fullValidationPaths: ["api/Contracts"], gateIds: ["tests"]
    };
    const explicit = new ValidationSession(repository, profile, "fix-and-validate", { validationIntent: "affected" });
    assert.equal(explicit.summary().scope, "api-only");
    assert.equal(explicit.summary().components, undefined);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

    test("reviewed component scopes select the union of applicable gates and retain executed failures", async () => {
      const { repository, profile } = apiFixture();
      try {
        delete profile.validation.apiOnly;
        profile.validation.changeAware = {
          baseRef: "validation-base",
          fullValidationPaths: ["api/Contracts"],
          scopes: [
            { paths: ["api"], gateIds: ["tests"] },
            { paths: ["web"], gateIds: ["frontend-tests"] }
          ]
        };
        writeFileSync(join(repository, ".github", "fixlab", "repository-profile.json"), JSON.stringify(profile));
        git(repository, ["add", "."]);
        git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "Component policy"]);
        git(repository, ["branch", "-f", "validation-base", "HEAD"]);
        writeFileSync(join(repository, "api", "service.cs"), "changed");
        const session = new ValidationSession(repository, profile, "validate-only", { validationIntent: "affected" });
        assert.equal(session.summary().scope, "affected");
        assert.deepEqual(session.summary().gates.map((gate) => gate.required), [true, false]);
        assert.equal((await session.run("frontend-tests", repository, profile)).outcome, "not-applicable");
        assert.equal((await session.run("tests", repository, profile)).status, 0);
        assert.equal(session.verify().status, "passed");
        writeFileSync(join(repository, "web", "view.ts"), "changed");
        assert.deepEqual(session.verify().gates.map((gate) => gate.required), [true, true]);
        assert.equal((await session.run("frontend-tests", repository, profile)).status, 23);
        writeFileSync(join(repository, "web", "view.ts"), "initial");
        assert.equal(session.verify().gates[1].required, true);
        assert.equal(session.summary().gates[1].status, "failed");
        writeFileSync(join(repository, "api", "service.cs"), "initial");
        writeFileSync(join(repository, "web", "view.ts"), "frontend only");
        const frontend = new ValidationSession(repository, profile, "validate-only", { validationIntent: "affected" });
        assert.deepEqual(frontend.summary().gates.map((gate) => gate.required), [false, true]);
        assert.equal((await frontend.run("tests", repository, profile)).outcome, "not-applicable");
        const recovered = new ValidationSession(repository, profile, "validate-only", {
          validationIntent: "affected", baseCommit: session.baseCommit, history: session.executedGates()
        });
        assert.deepEqual(recovered.summary().gates.map((gate) => gate.required), [true, true]);
        assert.equal(recovered.summary().gates[1].status, "failed");
        const legacy = new ValidationSession(repository, profile, "validate-only", {
          validationIntent: "affected", baseCommit: null
        });
        assert.equal(legacy.summary().scope, "all");
        for (const path of ["api/Contracts/response.cs", "unknown.txt"]) {
          writeFileSync(join(repository, path), "changed");
          assert.equal(session.verify().scope, "all");
        }
        const full = new ValidationSession(repository, profile, "validate-only", { validationIntent: "full" });
        assert.equal(full.summary().scope, "all");
      } finally {
        rmSync(repository, { recursive: true, force: true });
      }
    });

    test("component policies reject ambiguous, unbounded, and unknown gate mappings", () => {
      const { repository, profile } = apiFixture();
      try {
        const policy = {
          baseRef: "validation-base",
          fullValidationPaths: ["api/Contracts"],
          scopes: [{ paths: ["api"], gateIds: ["tests"] }]
        };
        assert.throws(() => validationGates({
          validation: { ...profile.validation, changeAware: policy }
        }, "validate-only"), /cannot combine/);
        delete profile.validation.apiOnly;
        for (const changed of [
          null, {}, { ...policy, baseRef: "--all" }, { ...policy, scopes: [] },
          { ...policy, scopes: [{ paths: ["../api"], gateIds: ["tests"] }] },
          { ...policy, scopes: [{ paths: ["api"], gateIds: ["unknown"] }] },
          { ...policy, scopes: [{ paths: ["api"], gateIds: ["tests", "tests"] }] }
        ]) {
          profile.validation.changeAware = changed;
          assert.throws(() => validationGates(profile, "validate-only"), /validation.changeAware/);
        }
      } finally {
        rmSync(repository, { recursive: true, force: true });
      }
    });
test("API-only validation excludes frontend execution without reporting it passed", async () => {
  const { repository, profile } = apiFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "corrected");
    const session = new ValidationSession(repository, profile, "validate-only", {
      validationIntent: "affected"
    });
    const excluded = await session.run("frontend-tests", repository, profile);
    assert.equal(excluded.outcome, "not-applicable");
    assert.match(excluded.summary, /NOT APPLICABLE/);
    assert.equal((await session.run("tests", repository, profile)).status, 0);
    const validation = session.verify();
    assert.equal(validation.status, "passed");
    assert.equal(validation.scope, "api-only");
    assert.match(validation.message, /API-scope validation passed/);
    assert.equal(validation.gates[1].status, "not-applicable");
    assert.equal(validation.gates[1].required, false);
    assert.match(validation.gates[1].reason, /API-only/);
    assert.equal(validation.gates[1].evidenceDirectory, undefined);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only validation is opt-in and explicit full validation never excludes gates", async () => {
  const { repository, profile } = apiFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "corrected");
    for (const validationIntent of ["full", "scoped"]) {
      const session = new ValidationSession(repository, profile, "validate-only", { validationIntent });
      assert.equal(session.summary().scope, "all");
      assert.equal((await session.run("frontend-tests", repository, profile)).status, 23);
      assert.equal(session.verify().status, "blocked");
    }
    delete profile.validation.apiOnly;
    const session = new ValidationSession(repository, profile, "validate-only", {
      validationIntent: "affected"
    });
    assert.equal(session.summary().scope, "all");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only status polling reuses checkpoint scope without repeatedly scanning Git", () => {
  const { repository, profile } = apiFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "corrected");
    const session = new ValidationSession(repository, profile, "validate-only", {
      validationIntent: "affected"
    });
    const classify = session.changeScope.bind(session);
    let inspections = 0;
    session.changeScope = () => {
      inspections += 1;
      return classify();
    };
    for (let read = 0; read < 20; read += 1) {
      assert.equal(session.summary().scope, "api-only");
    }
    assert.equal(inspections, 0);
    session.verify();
    assert.equal(inspections, 1);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only scope inspects committed, staged, unstaged, untracked, deleted and renamed paths", () => {
  const cases = [
    ["unstaged API", "api-only", (repository) => writeFileSync(join(repository, "api", "service.cs"), "changed")],
    ["staged API", "api-only", (repository) => {
      writeFileSync(join(repository, "api", "service.cs"), "changed");
      git(repository, ["add", "."]);
    }],
    ["committed API", "api-only", (repository) => {
      writeFileSync(join(repository, "api", "service.cs"), "changed");
      git(repository, ["add", "."]);
      git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "API change"]);
    }],
    ["untracked API", "api-only", (repository) => writeFileSync(join(repository, "api", "new.cs"), "new")],
    ["deleted API", "api-only", (repository) => rmSync(join(repository, "api", "service.cs"))],
    ["contract", "all", (repository) => writeFileSync(join(repository, "api", "Contracts", "response.cs"), "changed")],
    ["untracked frontend", "all", (repository) => writeFileSync(join(repository, "web", "new.ts"), "new")],
    ["shared configuration", "all", (repository) => writeFileSync(join(repository, "shared.json"), "{}")],
    ["renamed out of API", "all", (repository) => renameSync(join(repository, "api", "service.cs"), join(repository, "web", "service.cs"))],
    ["staged frontend hidden by worktree", "all", (repository) => {
      writeFileSync(join(repository, "web", "view.ts"), "staged");
      git(repository, ["add", "."]);
      writeFileSync(join(repository, "web", "view.ts"), "initial");
    }],
    ["committed frontend hidden by worktree", "all", (repository) => {
      writeFileSync(join(repository, "web", "view.ts"), "committed");
      git(repository, ["add", "."]);
      git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "Frontend change"]);
      writeFileSync(join(repository, "web", "view.ts"), "initial");
    }],
    ["directory prefix lookalike", "all", (repository) => {
      mkdirSync(join(repository, "api-extra"));
      writeFileSync(join(repository, "api-extra", "new.cs"), "new");
    }],
    ["empty diff", "all", () => {}]
  ];
  for (const [name, expected, change] of cases) {
    const { repository, profile } = apiFixture();
    try {
      change(repository);
      const session = new ValidationSession(repository, profile, "validate-only", {
        validationIntent: "affected"
      });
      assert.equal(session.summary().scope, expected, name);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  }
});

test("API-only scope expands after edits, preserves failures and never rebases saved evidence", async () => {
  const { repository, profile } = apiFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "corrected");
    const session = new ValidationSession(repository, profile, "validate-only", {
      validationIntent: "affected"
    });
    assert.equal((await session.run("tests", repository, profile)).status, 0);
    assert.equal(session.verify().status, "passed");
    writeFileSync(join(repository, "web", "view.ts"), "frontend change");
    assert.equal(session.verify().scope, "all");
    assert.equal(session.verify().status, "blocked");
    assert.equal(session.summary().gates[0].status, "stale");
    assert.equal((await session.run("frontend-tests", repository, profile)).status, 23);
    writeFileSync(join(repository, "web", "view.ts"), "initial");
    assert.equal(session.verify().scope, "api-only");
    assert.equal(session.summary().gates[1].status, "failed");
    assert.equal(session.summary().gates[1].required, true);
    assert.equal(session.verify().status, "blocked");
    const baseline = session.baseCommit;
    git(repository, ["add", "."]);
    git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "Correct API"]);
    git(repository, ["branch", "-f", "validation-base", "HEAD"]);
    const restored = new ValidationSession(repository, profile, "validate-only", {
      validationIntent: "affected", baseCommit: baseline
    });
    assert.equal(restored.baseCommit, baseline);
    assert.equal(restored.summary().scope, "api-only");
    assert.equal(restored.summary().status, "pending");
    for (const baseCommit of [null, "f".repeat(40)]) {
      const unknown = new ValidationSession(repository, profile, "validate-only", {
        validationIntent: "affected", baseCommit
      });
      assert.equal(unknown.summary().scope, "all");
      assert.ok(unknown.summary().reason);
    }
    const missingRefProfile = structuredClone(profile);
    missingRefProfile.validation.apiOnly.baseRef = "missing-base";
    const unknown = new ValidationSession(repository, missingRefProfile, "validate-only", {
      validationIntent: "affected"
    });
    assert.equal(unknown.summary().scope, "all");
    assert.match(unknown.summary().reason, /Could not verify/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only policy rejects ambiguous configuration instead of silently weakening gates", () => {
  const { repository, profile } = apiFixture();
  try {
    for (const invalid of [
      null, { baseRef: "" }, { gateIds: [] }, { gateIds: ["unknown"] },
      { gateIds: ["tests", "tests"] }, { baseRef: "--all" },
      { paths: [] }, { paths: ["."] }, { paths: ["../api"] },
      { paths: ["C:\\api"] }, { paths: ["/api"] }, { paths: ["api/**"] },
      { fullValidationPaths: [] }, { fullValidationPaths: ["api/../web"] }
    ]) {
      const changed = structuredClone(profile);
      changed.validation.apiOnly = invalid === null ? null : { ...changed.validation.apiOnly, ...invalid };
      assert.throws(() => validationGates(changed, "validate-only"), /validation.apiOnly/);
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("API-only recovery keeps executed gate outcomes but never trusts saved passes", async () => {
  const { repository, profile } = apiFixture();
  try {
    writeFileSync(join(repository, "api", "service.cs"), "corrected");
    for (const status of ["passed", "failed", "cancelled", "stale", "running"]) {
      const session = new ValidationSession(repository, profile, "validate-only", {
        validationIntent: "affected",
        history: { complete: true, gates: [{ id: "frontend-tests", status, exitCode: 23 }] }
      });
      const restored = session.summary().gates[1];
      assert.equal(restored.required, true);
      assert.equal(restored.status, ["failed", "cancelled"].includes(status) ? status : "stale");
      assert.equal(restored.exitCode, 23);
      assert.equal((await session.run("tests", repository, profile)).status, 0);
      assert.equal(session.summary().status, "blocked");
      assert.equal(session.executedGates().gates.length, 2);
    }
    const unknown = new ValidationSession(repository, profile, "validate-only", {
      validationIntent: "affected", history: null
    });
    assert.equal(unknown.summary().scope, "all");
    assert.match(unknown.summary().reason, /history is unavailable/);
    assert.equal(unknown.executedGates().complete, false);
    for (const history of [
      {}, { complete: true, gates: [{ id: "unknown", status: "passed" }] },
      { complete: true, gates: [{ id: "tests", status: "invented" }] },
      { complete: true, gates: [{ id: "tests", status: "passed", exitCode: "0" }] },
      { complete: true, gates: [{ id: "tests", status: "failed" }, { id: "tests", status: "passed" }] }
    ]) {
      assert.throws(() => new ValidationSession(repository, profile, "validate-only", { history }), /Saved validation history is invalid/);
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("validation gate configuration is explicit and bounded", () => {
  assert.equal(validationGates({}, "validate-only"), null);
  assert.deepEqual(validationGates({}, "playwright-only"), []);
  for (const gates of [[], new Array(21).fill({}), [{ id: "../escape" }]]) {
    assert.throws(() => validationGates({ validation: { gates } }, "validate-only"), /gate/);
  }
  for (const args of [
    ["run", "test:e2e"], ["run", "test:integration"], ["run", "format"],
    ["run", "validate"], ["ci"], ["install"]
  ]) {
    assert.equal(reusableValidationCommand("npm", args), false);
  }
  assert.equal(reusableValidationCommand("npx", ["playwright", "test"]), false);
  assert.equal(reusableValidationCommand("npm", ["run", "type-check"]), true);
});

test("gates bind actual results to one Git worktree and invalidate changed instructions", async () => {
  const { repository, profile } = fixture();
  const worktree = mkdtempSync(join(tmpdir(), "fixlab-gate-worktree-"));
  const other = fixture();
  try {
    git(repository, ["worktree", "add", "--quiet", "--detach", worktree]);
    const session = new ValidationSession(repository, profile, "validate-only");
    await assert.rejects(session.run("tests", other.repository, profile), /this repository/);
    assert.equal((await session.run("tests", worktree, profile)).status, 0);
    assert.equal(session.verify().status, "passed");
    await assert.rejects(session.run("tests", repository, profile), /same worktree/);
    writeFileSync(join(worktree, "AGENTS.md"), "New instructions");
    assert.equal(session.verify().gates[0].status, "stale");
    assert.equal((await session.run("tests", worktree, profile)).status, 0);
    writeFileSync(join(worktree, ".github", "fixlab", "repository-profile.json"), "{}");
    assert.equal(session.verify().status, "blocked");
  } finally {
    git(repository, ["worktree", "remove", "--force", worktree]);
    rmSync(repository, { recursive: true, force: true });
    rmSync(other.repository, { recursive: true, force: true });
  }
});

test("failed, timed out, cancelled, and source-mutating checks cannot pass gates", async () => {
  const { repository, profile } = fixture();
  try {
    for (const script of [
      "process.exitCode=2",
      "setTimeout(()=>{},10000)",
      "require('node:fs').writeFileSync('source.txt','changed')"
    ]) {
      profile.validation.gates[0].args = ["-e", script];
      profile.validation.gates[0].timeoutSeconds = script.includes("setTimeout") ? 1 : 30;
      const session = new ValidationSession(repository, profile, "validate-only");
      const result = await session.run("tests", repository, profile, { terminationGraceMs: 10 });
      assert.notEqual(result.status, 0);
      assert.notEqual(session.summary().gates[0].status, "passed");
    }
    const session = new ValidationSession(repository, profile, "validate-only");
    let kills = 0;
    const run = session.run("tests", repository, profile, {
      terminationGraceMs: 10,
      spawn() {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => { kills += 1; };
        setImmediate(() => session.cancel());
        return child;
      }
    });
    assert.equal((await run).status, 130);
    assert.equal(session.summary().gates[0].status, "cancelled");
    assert.ok(kills >= 1);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("a nonzero gate exit with changed inputs is stale and preserves the original failure evidence", async () => {
  const { repository, profile } = fixture();
  try {
    profile.validation.gates[0].args = [
      "-e", "require('node:fs').writeFileSync('source.txt','changed');process.exitCode=2"
    ];
    const session = new ValidationSession(repository, profile, "validate-only");
    const result = await session.run("tests", repository, profile);
    assert.equal(result.status, 2);
    assert.match(result.summary, /source inputs changed during validation/);
    assert.equal(session.summary().gates[0].status, "stale");
    assert.equal(session.summary().gates[0].exitCode, 2);
    assert.equal(session.summary().status, "blocked");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("component validation fingerprints the whole repository from its Git root", () => {
  const { repository } = fixture();
  try {
    const component = join(repository, "backend component");
    mkdirSync(component);
    writeFileSync(join(component, "service.cs"), "initial backend");
    git(repository, ["add", "."]);
    git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test",
      "commit", "--quiet", "-m", "component"]);
    const initial = repositoryState(repository);
    assert.deepEqual(repositoryState(component), initial);
    writeFileSync(join(repository, "source.txt"), "changed outside component");
    const changed = repositoryState(component);
    assert.deepEqual(changed, repositoryState(repository));
    assert.notEqual(changed.worktreeHash, initial.worktreeHash);
    writeFileSync(join(repository, "AGENTS.md"), "New whole-repository instructions");
    assert.notEqual(repositoryState(component).instructionHash, changed.instructionHash);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("gates fingerprint unstaged deletions and renames including instructions", async () => {
  for (const operation of ["delete", "rename"]) {
    const { repository, profile } = fixture();
    try {
      writeFileSync(join(repository, "AGENTS.md"), "Tracked instructions");
      git(repository, ["add", "AGENTS.md"]);
      git(repository, ["-c", "user.name=FixLab Test", "-c", "user.email=fixlab@example.test", "commit", "--quiet", "-m", "instructions"]);
      const initial = repositoryState(repository);
      const session = new ValidationSession(repository, profile, "validate-only");
      assert.equal((await session.run("tests", repository, profile)).status, 0);
      for (const path of ["source.txt", "AGENTS.md"]) {
        if (operation === "delete") {
          rmSync(join(repository, path));
        } else {
          renameSync(join(repository, path), join(repository, `renamed-${path}`));
        }
      }
      const changed = repositoryState(repository);
      assert.notEqual(changed.worktreeHash, initial.worktreeHash);
      assert.notEqual(changed.instructionHash, initial.instructionHash);
      assert.equal(session.verify().gates[0].status, "stale");
      assert.equal((await session.run("tests", repository, profile)).status, 0);
      assert.equal(session.verify().status, "passed");
      git(repository, ["add", "-A"]);
      assert.equal(session.verify().gates[0].status, "stale");
      assert.equal((await session.run("tests", repository, profile)).status, 0);
      assert.equal(session.verify().status, "passed");
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  }
});

test("repository memory invalidates on source and instruction edits without retaining contents", () => {
  const { repository } = fixture();
  try {
    const initial = createCacheContext(repository);
    writeFileSync(join(repository, "source.txt"), "modified source");
    const source = createCacheContext(repository);
    assert.notEqual(source.key, initial.key);
    writeFileSync(join(repository, "AGENTS.md"), "Private instruction content");
    const instruction = createCacheContext(repository);
    assert.notEqual(instruction.instructionHash, source.instructionHash);
    assert.doesNotMatch(JSON.stringify(instruction), /Private instruction content|modified source/);
    assert.equal(readFileSync(join(repository, "source.txt"), "utf8"), "modified source");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});
