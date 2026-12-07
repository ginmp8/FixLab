import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dashboardAudit, dashboardControl, dashboardConversation } from "../mcp/dashboard-client.js";
import { randomUUID } from "node:crypto";
import { auditToolEvent } from "../dashboard/execution-audit.js";

const server = fileURLToPath(new URL("../mcp/server.js", import.meta.url));

async function startServer() {
  const child = spawn(process.execPath, [server], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = [];
  lines.on("line", (line) => responses.push(JSON.parse(line)));

  async function request(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = responses.find((item) => item.id === message.id);
      if (response) {
        return response;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`MCP response timed out for ${message.method}`);
  }

  async function stop() {
    child.stdin.end();
    await once(child, "exit");
  }

  return { request, stop };
}

test("MCP server initializes and lists FixLab tools", async () => {
  const client = await startServer();
  try {
    const initialized = await client.request({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1" }
      }
    });
    assert.equal(initialized.result.serverInfo.name, "fixlab");

    const listed = await client.request({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {}
    });
    assert.deepEqual(
      listed.result.tools.map((tool) => tool.name),
      ["fixlab_inspect_repository", "fixlab_validation_commands", "fixlab_dashboard_status", "fixlab_dashboard_reply", "fixlab_dashboard_control", "fixlab_dashboard_audit"]
    );
    for (const tool of listed.result.tools) {
      assert.equal(tool.annotations?.readOnlyHint,
        ["fixlab_inspect_repository", "fixlab_validation_commands", "fixlab_dashboard_status", "fixlab_dashboard_audit"].includes(tool.name),
        tool.name);
    }
    assert.equal(listed.result.tools.at(-1)._meta, undefined, "text-only hosts get no UI metadata");
    await client.request({ jsonrpc: "2.0", id: 3, method: "initialize", params: {
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
    } });
    const apps = await client.request({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    assert.equal(apps.result.tools.at(-1)._meta.ui.resourceUri, "ui://fixlab/job-audit");
    assert.deepEqual(apps.result.tools.find(tool => tool.name === "fixlab_dashboard_control")._meta.ui.visibility, ["model"]);
    const resource = await client.request({ jsonrpc: "2.0", id: 5, method: "resources/read",
      params: { uri: "ui://fixlab/job-audit" } });
    assert.equal(resource.result.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(resource.result.contents[0]._meta.ui.csp.connectDomains, []);
    const denied = await client.request({ jsonrpc: "2.0", id: 6, method: "resources/read",
      params: { uri: "file://private/state.json" } });
    assert.match(denied.error.message, /Only the declared/);
  } finally {
    await client.stop();
  }
});

test("MCP audit reads the exact historical job without posting, changing workspace or accepting raw output", async () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-mcp-audit-"));
  const instanceId = randomUUID();
  const jobId = randomUUID();
  const profileDirectory = join(repository, ".github", "fixlab");
  mkdirSync(profileDirectory, { recursive: true });
  const profilePath = join(profileDirectory, "repository-profile.json");
  writeFileSync(profilePath, JSON.stringify({ browserAutomation: { authentication: { statusPaths: [] } } }));
  const event = auditToolEvent({ type: "tool.execution_start", data: {
    toolCallId: "historical-source", toolName: "read_file", arguments: { path: "src/example.js" }
  } }, repository);
  let raw = false;
  const methods = [];
  const dashboard = createServer((request, response) => {
    methods.push(request.method);
    response.setHeader("Content-Type", "application/json");
    if (request.url.startsWith("/api/job/audit")) {
      const query = new URL(request.url, "http://localhost").searchParams;
      assert.equal(query.get("instanceId"), instanceId);
      assert.equal(query.get("jobId"), jobId);
      response.end(JSON.stringify({ instanceId, jobId, repository,
        events: raw ? [{ rawResult: "private-result-sentinel" }] : [event],
        dropped: 0, notice: "untrusted notice is not propagated" }));
    } else {
      response.end(JSON.stringify({ repository, instanceId, job: { id: randomUUID(), status: "running" },
        question: null, workspaceReview: null }));
    }
  });
  dashboard.listen(0, "127.0.0.1");
  await once(dashboard, "listening");
  const client = await startServer();
  const args = { repository, port: dashboard.address().port, instanceId, jobId };
  try {
    const result = await client.request({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "fixlab_dashboard_audit", arguments: args } });
    assert.equal(result.result.structuredContent.selection.jobId, jobId);
    assert.doesNotMatch(JSON.stringify(result.result), /untrusted notice/);
    assert.match(JSON.stringify(result.result), /example\.js/);
    mkdirSync(join(repository, "src"));
    symlinkSync(join(repository, "src"), join(repository, "state-alias"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(profilePath, JSON.stringify({ browserAutomation: { authentication: { statusPaths: ["state-alias/example.js"] } } }));
    const protectedResult = await dashboardAudit(args);
    assert.equal(protectedResult.audit.events.length, 1);
    assert.deepEqual(protectedResult.audit.events[0].paths, []);
    await assert.rejects(dashboardAudit({ ...args, instanceId: randomUUID() }), /instance changed/);
    raw = true;
    await assert.rejects(dashboardAudit(args), /unsafe execution audit/);
    assert.ok(methods.every(method => method === "GET"));
  } finally {
    await client.stop();
    dashboard.closeAllConnections();
    await new Promise(resolve => dashboard.close(resolve));
    rmSync(repository, { recursive: true, force: true });
  }
});

test("MCP server reports repository profile readiness", async () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-mcp-"));
  const profileDirectory = join(repository, ".github", "fixlab");
  mkdirSync(profileDirectory, { recursive: true });
  writeFileSync(
    join(profileDirectory, "repository-profile.json"),
    JSON.stringify({
      name: "Example",
      applications: { frontend: {} },
      environments: { DEV: {} },
      browserAutomation: {}
    })
  );

  const client = await startServer();
  try {
    const response = await client.request({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "fixlab_inspect_repository",
        arguments: { repository }
      }
    });

    const result = JSON.parse(response.result.content[0].text);
    assert.equal(result.profileReady, true);
    assert.equal(result.name, "Example");
    assert.deepEqual(result.applicationNames, ["frontend"]);
  } finally {
    await client.stop();
    rmSync(repository, { recursive: true, force: true });
  }
});

test("MCP recovery waits past the short response deadline without replaying accepted requests", async t => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-mcp-recovery-"));
  const state = { repository, controlProtocol: 1, instanceId: "instance-a",
    job: { id: "job-a", status: "blocked" }, question: null, workspaceReview: null };
  let onPost;
  let postCount = 0;
  const dashboard = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST") {
      postCount += 1;
      onPost(response);
    } else {
      response.end(JSON.stringify(state));
    }
  });
  dashboard.listen(0, "127.0.0.1");
  await once(dashboard, "listening");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const args = { repository, port: dashboard.address().port,
    instanceId: state.instanceId, jobId: state.job.id, confirmed: true };
  try {
    for (const action of ["continue", "retry", "job-resume", "job-restart", "comment", "retry-expired"]) {
      const arrived = new Promise(resolve => { onPost = resolve; });
      postCount = 0;
      let settled = false;
      const pending = (action.startsWith("job-")
        ? dashboardControl({ ...args, operation: action, parameters: {} })
        : dashboardConversation({ ...args, action: action === "retry-expired" ? "retry" : action,
          details: "Reviewed recovery answer." }, true))
        .then(result => ({ result }), error => ({ error }))
        .then(outcome => { settled = true; return outcome; });
      const response = await arrived;
      t.mock.timers.tick(action === "retry-expired" ? 7260001 : 10001);
      await new Promise(resolve => setImmediate(resolve));
      if (action === "comment" || action === "retry-expired") {
        assert.equal(settled, true, `${action} must retain its bounded deadline`);
        const outcome = await pending;
        assert.match(outcome.error.message, /timed out/);
      } else {
        assert.equal(settled, false, `${action} must wait for accepted preparation`);
        response.end(JSON.stringify(state));
        const outcome = await pending;
        assert.equal(outcome.error, undefined, outcome.error?.message);
        assert.equal((outcome.result.state ?? outcome.result).job.id, state.job.id);
      }
      assert.equal(postCount, 1, `${action} must never replay the POST`);
    }
  } finally {
    t.mock.timers.reset();
    dashboard.closeAllConnections();
    await new Promise(resolve => dashboard.close(resolve));
    rmSync(repository, { recursive: true, force: true });
  }
});

test("MCP dashboard bridge is asynchronous, explicit and bound to repository, instance and job", async () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-mcp-dashboard-"));
  const state = { repository, controlProtocol: 1, instanceId: "instance-a", job: { id: "job-a", status: "blocked" }, question: null, workspaceReview: null };
  let replyCount = 0;
  let received;
  const dashboard = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST") {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
      }
      received = JSON.parse(body);
      replyCount += 1;
    }
    response.end(JSON.stringify(state));
  });
  dashboard.listen(0, "127.0.0.1");
  await once(dashboard, "listening");
  const client = await startServer();
  let id = 10;
  const call = (name, args) => client.request({
    jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args }
  });
  const args = { repository, port: dashboard.address().port };
  try {
    const status = await call("fixlab_dashboard_status", args);
    assert.equal(JSON.parse(status.result.content[0].text).instanceId, state.instanceId);
    for (const bad of [
      { confirmed: false, instanceId: state.instanceId, jobId: state.job.id },
      { confirmed: true, instanceId: "old-instance", jobId: state.job.id },
      { confirmed: true, instanceId: state.instanceId, jobId: "old-job" }
    ]) {
      const rejected = await call("fixlab_dashboard_reply", {
        ...args, action: "continue", details: "Continue scoped checks.", ...bad
      });
      assert.match(rejected.error.message, /explicit answer|current dashboard/);
    }
    assert.equal(replyCount, 0);
    const answer = await call("fixlab_dashboard_reply", {
      ...args, ...state, jobId: state.job.id, confirmed: true,
      action: "continue", details: "Run scoped tests; defer full regression.", validationIntent: "scoped"
    });
    assert.equal(answer.result.isError, false);
    assert.equal(replyCount, 1);
    assert.equal(received.validationIntent, "scoped");
    assert.equal(received.jobId, state.job.id);
    state.job.status = "running";
    state.question = {
      kind: "runtime-question", requestId: "question-a", responseChannel: "conversation",
      message: "Which test scope?", choices: ["Focused"], actions: ["answer"]
    };
    const answered = await call("fixlab_dashboard_reply", {
      ...args, instanceId: state.instanceId, jobId: state.job.id, confirmed: true,
      action: "answer", requestId: "question-a", details: "Focused"
    });
    assert.equal(answered.result.isError, false);
    assert.equal(received.requestId, "question-a");
    assert.equal(received.action, "answer");
    const beforeStale = replyCount;
    for (const change of [
      { requestId: "old-question" }, { validationIntent: "scoped" }, { reviewedWorkspace: {} }
    ]) {
      const rejected = await call("fixlab_dashboard_reply", {
        ...args, instanceId: state.instanceId, jobId: state.job.id, confirmed: true,
        action: "answer", requestId: "question-a", details: "Focused", ...change
      });
      assert.match(rejected.error.message, /request ID/);
    }
    state.question = { kind: "runtime-input", requestId: "permission-a", responseChannel: "dashboard", actions: [] };
    const permission = await call("fixlab_dashboard_reply", {
      ...args, instanceId: state.instanceId, jobId: state.job.id, confirmed: true,
      action: "answer", requestId: "permission-a", details: "Allow"
    });
    assert.match(permission.error.message, /permissions.*dashboard/);
    assert.equal(replyCount, beforeStale);
    state.question = null;
    const controlled = await call("fixlab_dashboard_control", {
      ...args, instanceId: state.instanceId, jobId: state.job.id, confirmed: true,
      operation: "permission-review",
      parameters: { jobId: state.job.id, requestId: "request-a", directory: repository, action: "approve-directory" }
    });
    assert.equal(controlled.result.isError, false);
    assert.equal(JSON.parse(controlled.result.content[0].text).operation, "permission-review");
    assert.equal(received.action, "review-directory", "a review cannot be changed into an approval");
    state.controlProtocol = 0;
    const incompatible = await call("fixlab_dashboard_control", {
      ...args, instanceId: state.instanceId, jobId: state.job.id, confirmed: true,
      operation: "frontend-stop", parameters: {}
    });
    assert.match(incompatible.error.message, /Update the FixLab dashboard/);
    state.controlProtocol = 1;
    const wrong = await call("fixlab_dashboard_status", { ...args, port: 0 });
    assert.match(wrong.error.message, /loopback dashboard port/);
    const invalid = await call("fixlab_dashboard_status", { ...args, port: "http://example.test" });
    assert.match(invalid.error.message, /loopback dashboard port/);
    state.repository = tmpdir();
    const mismatch = await call("fixlab_dashboard_status", args);
    assert.match(mismatch.error.message, /repository mismatch/);
  } finally {
    await client.stop();
    await new Promise((resolve) => dashboard.close(resolve));
    rmSync(repository, { recursive: true, force: true });
  }
});

test("MCP dashboard bridge rejects oversized, malformed and redirect responses without following them", async () => {
  const repository = mkdtempSync(join(tmpdir(), "fixlab-mcp-response-"));
  let mode = "large";
  const dashboard = createServer((_request, response) => {
    if (mode === "redirect") {
      response.writeHead(302, { Location: "http://example.test" });
      response.end(JSON.stringify({ error: "redirect refused" }));
    } else {
      response.end(mode === "large" ? "x".repeat(129 * 1024) : "{invalid");
    }
  });
  dashboard.listen(0, "127.0.0.1");
  await once(dashboard, "listening");
  const client = await startServer();
  try {
    for (const [index, value] of ["large", "malformed", "redirect"].entries()) {
      mode = value;
      const result = await client.request({
        jsonrpc: "2.0", id: index + 30, method: "tools/call",
        params: { name: "fixlab_dashboard_status", arguments: { repository, port: dashboard.address().port } }
      });
      assert.ok(result.error, `${value} must not produce success-shaped status`);
    }
  } finally {
    await client.stop();
    await new Promise((resolve) => dashboard.close(resolve));
    rmSync(repository, { recursive: true, force: true });
  }
});
