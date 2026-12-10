import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  createRuntimeRequestBridge,
  MAX_RUNTIME_REQUESTS,
  NATIVE_RUNTIME_REVIEW_GUIDANCE,
  PERMISSION_RECOVERY_GUIDANCE,
  runtimeConversationQuestion,
  runtimePermissionPrompt,
  runtimeQuestionPrompt,
  safeRuntimeText,
  validateRuntimeUsage
} from "../dashboard/runtime-requests.js";
import { createCopilotClient, extensionLaunchProvider, runCopilotSession } from "../dashboard/copilot-session.js";
import { join, resolve } from "node:path";
import { appendAuditEvent, auditToolEvent, retainedExecutionAudit } from "../dashboard/execution-audit.js";

test("SDK audit events retain actual completion metadata without raw arguments, results or private paths", () => {
  const repository = resolve(import.meta.dirname, "..");
  const protectedPath = join(repository, "src", "session.js");
  const audit = { events: [], dropped: 0 };
  const start = auditToolEvent({ type: "tool.execution_start", data: {
    toolCallId: "synthetic-call", toolName: "powershell",
    arguments: { command: "npm test", path: "src\\example.js", token: "synthetic-private-value" }
  } }, repository);
  appendAuditEvent(audit, start, repository);
  const complete = auditToolEvent({ type: "tool.execution_complete", data: {
    toolCallId: "synthetic-call", success: false,
    result: { content: "synthetic-private-value", detailedContent: "customer-payload-sentinel" },
    fileEdits: [
      { path: join(repository, "src", "example.js") },
      { path: protectedPath },
      { path: join(repository, ".auth", "state.json") },
      { path: resolve(repository, "..", "outside.js") },
      { path: "src\\..\\..\\outside.js" }
    ]
  } }, repository, [protectedPath]);
  appendAuditEvent(audit, complete, repository);
  assert.equal(audit.events[1].tool, "powershell");
  assert.equal(audit.events[1].status, "failed");
  assert.equal(audit.events[1].command, "npm test");
  assert.deepEqual(audit.events[1].paths, [join("src", "example.js")]);
  assert.equal(audit.events[1].committedEdits, true, "partial failures may still commit a file edit");
  assert.doesNotMatch(JSON.stringify(audit), /synthetic-private-value|customer-payload-sentinel|session\.js|outside\.js|\.auth/);
  assert.equal(auditToolEvent({ type: "assistant.message", data: { content: "Claimed edit" } }, repository), null);
  assert.equal(auditToolEvent({ type: "tool.execution_start", data: {
    toolCallId: "unsafe-command", toolName: "powershell",
    arguments: { command: "curl https://private.example.test/data -H 'Authorization: Bearer secret-value'" }
  } }, repository).command, null);
  assert.throws(() => appendAuditEvent(audit, { ...start, rawResult: "unsafe" }, repository), /unsafe/);
  assert.throws(() => retainedExecutionAudit({ events: [{ ...start, rawResult: "unsafe" }], dropped: 0 }, repository), /unsafe/);
  assert.throws(() => retainedExecutionAudit({ events: [{ ...start, paths: [null] }], dropped: 0 }, repository), /unsafe/);
  const newlyProtected = retainedExecutionAudit(audit, repository, [join(repository, "src")]);
  assert.equal(newlyProtected.events.length, audit.events.length);
  assert.deepEqual(newlyProtected.events[0].paths, []);
  assert.throws(() => appendAuditEvent(audit, start, repository, [join(repository, "src")]), /unsafe/);
  for (let index = 0; index < 150; index += 1) { appendAuditEvent(audit, start, repository); }
  assert.ok(audit.dropped > 0);
  assert.deepEqual(retainedExecutionAudit(audit, repository), audit);
});

test("native SDK accepts default and experimental protocol-4 client settings", async () => {
  for (const model of [undefined, "hydrafusion"]) {
    const config = {
      repository: resolve(import.meta.dirname, ".."),
      packageRoot: resolve(import.meta.dirname, ".."),
      model
    };
    const client = await createCopilotClient(config);
    assert.deepEqual(await client.stop(), []);
  }
});

function managedPolicyRpc(policy = { failClosed: false }) {
  return {
    managedSettings: { async get() { return policy; } },
    model: { async getCurrent() { return { modelId: "synthetic-model" }; } },
    metadata: { async recomputeContextTokens() { return { messagesTokenCount: 0 }; } }
  };
}

function fixture() {
  const sent = [];
  let requests = [];
  const bridge = createRuntimeRequestBridge({
    send: (message) => sent.push(message),
    onChange: (value) => { requests = value; }
  });
  const permission = (command = "npm test") => ({
    ...runtimePermissionPrompt({ kind: "shell", fullCommandText: command }),
    id: randomUUID()
  });
  return { bridge, sent, permission, get requests() { return requests; } };
}

test("connected blockers distinguish answerable questions from private questions and permission recovery", () => {
  const question = {
    ...runtimeQuestionPrompt({ question: "Which test scope?", choices: ["Focused", "Full"] }),
    id: randomUUID()
  };
  const view = runtimeConversationQuestion(question);
  assert.equal(view.kind, "runtime-question");
  assert.equal(view.requestId, question.id);
  assert.equal(view.message, "Which test scope?");
  assert.deepEqual(view.choices, ["Focused", "Full"]);
  assert.deepEqual(view.actions, ["answer"]);
  for (const request of [
    { ...question, details: "Allow GET https://private.example.test/path?" },
    { ...question, choices: ["https://private.example.test/path"] },
    { ...question, details: "Enter the verification code" },
    { ...question, title: "Enter your PIN" },
    ...["Enter your API key", "Enter your refresh token", "Enter your PIN",
      "API key?", "Refresh token required to continue:", "PIN?", "API keys?", "Refresh tokens:", "Passcode?", "Credentials:"]
      .map((details) => ({ ...question, details }))
  ]) {
    const hidden = runtimeConversationQuestion(request);
    assert.equal(hidden.responseChannel, "dashboard");
    assert.deepEqual(hidden.actions, []);
    assert.doesNotMatch(JSON.stringify(hidden), /private\.example|verification code/);
    if (!request.details.includes("https:") && !request.choices.some((value) => value.includes("https:"))) {
      assert.throws(() => fixture().bridge.receive(request), /invalid/);
    }
  }
  const blocked = runtimeConversationQuestion({
    ...runtimePermissionPrompt({ kind: "write", fileName: "test.js", diff: 'const token = "private-sentinel";' }),
    id: randomUUID()
  });
  assert.equal(blocked.kind, "runtime-input");
  assert.deepEqual(blocked.blockedReasons, ["sensitive-content"]);
  assert.equal(blocked.canRecover, true);
  assert.match(blocked.message, /Deny and request safe recovery/);
  assert.doesNotMatch(JSON.stringify(blocked), /private-sentinel|test\.js/);
});

test("blocked permission diagnostics distinguish causes without exposing original details", () => {
  for (const [request, expected] of [
    [{ kind: "shell", fullCommandText: "x".repeat(8193) }, ["oversized"]],
    [{ kind: "write", fileName: "test.js", diff: 'const token = "synthetic-private-value";' }, ["sensitive-content"]],
    [{ kind: "shell", fullCommandText: "test\u0000command" }, ["control-characters"]],
    [{ kind: "read", path: ".auth/user.json" }, ["sensitive-path"]],
    [{ kind: "unknown" }, ["unsupported"]]
  ]) {
    const view = runtimePermissionPrompt(request);
    assert.equal(view.canApprove, false);
    assert.deepEqual(view.blockedReasons, expected);
    assert.doesNotMatch(view.details, /synthetic-private-value|x{100}/u);
    const state = fixture();
    state.bridge.receive({ ...view, id: randomUUID() });
    assert.deepEqual(state.requests[0].blockedReasons, expected);
  }
});

test("authorization source identifiers are reviewable without exposing authorization values", () => {
  const encoded = Buffer.from("synthetic-user:synthetic-value").toString("base64");
  const prompt = runtimePermissionPrompt({
    kind: "write", fileName: "FeatureFlagsController.cs",
    diff: 'using Microsoft.AspNetCore.Authorization;\n[Authorize]\npublic class FeatureFlagsController {}\nconst mode = "Basic authentication";'
  });
  assert.equal(prompt.canApprove, true);
  assert.equal(prompt.canUseFileTrust, true);
  for (const diff of [
    'const contacts = ["https://example.invalid","support@example.invalid"];',
    'const contacts = ["https://example.invalid","mailto:support@example.invalid"];',
    JSON.stringify('const contacts = ["https://example.invalid","support@example.invalid"];'),
    JSON.stringify(JSON.stringify('const contacts = ["https://example.invalid","support@example.invalid"];')),
    "const contacts = ['https://example.invalid','support@example.invalid'];",
    'const contacts = {"https://example.invalid":"support@example.invalid"};',
    "const contacts = {'https://example.invalid':'support@example.invalid'};",
    'const url="https://example.invalid",owner="support@example.invalid";',
    '<a href="https://example.invalid">support@example.invalid</a>',
    "<a href='https://example.invalid'>support@example.invalid</a>"
  ]) {
    const safe = runtimePermissionPrompt({ kind: "write", fileName: "test.js", diff });
    assert.equal(safe.canApprove, true, diff);
    assert.equal(safe.canUseFileTrust, true, diff);
  }
  const state = fixture();
  state.bridge.receive({ ...prompt, id: randomUUID() });
  assert.equal(state.requests[0].canApprove, true);
  for (const diff of [
    'Authorization: Basic synthetic-private-value',
    'const headers = { "Authorization": "synthetic-private-value" };',
    'const authorization = "synthetic-private-value";',
    'const rawAuthorizationHeader = "synthetic-private-value";',
    'authorization header is synthetic-private-value',
    'headers["Authorization"] = "Basic synthetic-private-value";',
    "headers['authorization'] = 'Basic synthetic-private-value';",
    'headers.set("Authorization", "Basic synthetic-private-value");',
    'headers.append("AUTHORIZATION", "Basic synthetic-private-value");',
    'xhr.setRequestHeader("Authorization", "Basic synthetic-private-value");',
    JSON.stringify({ source: 'headers["Authorization"] = "Basic synthetic-private-value";' }),
    JSON.stringify(JSON.stringify({ source: 'headers.set("Authorization", "Basic synthetic-private-value");' })),
    '{"Account\\u004bey":"synthetic-private-value"}',
    '{"Acc\\u0065ssKey":"synthetic-private-value"}',
    '@@ -1 +1 @@\n-{}\n+{"Account\\u004bey":"synthetic-private-value"}',
    'Recorded change: {"Acc\\u0065ssKey":"synthetic-private-value"}',
    `Recorded change: ${JSON.stringify('{"Account\\u004bey":"synthetic-private-value"}')}`,
    'Recorded "change: {"Account\\u004bey":"synthetic-private-value"}',
    '@@ -1 +1 @@\n+const value = "unfinished\n+{"Acc\\u0065ssKey":"synthetic-private-value"}',
    `Recorded "unfinished\n${'\\"'.repeat(32)}{"Account\\u004bey":"synthetic-private-value"}`,
    '+  "Account\\u004bey"\n+  : "synthetic-private-value"',
    `Recorded "change: headers.set(${" ".repeat(127)}"Authorizatio\\u006e", "synthetic-private-value");`,
    `Recorded "change: headers.${" ".repeat(200)}append(${" ".repeat(200)}"Authorizatio\\u006e", "synthetic-private-value");`,
    "https://reviewer:synthetic-private-value\t@example.invalid",
    'https://reviewer:space synthetic-private-value"tail@example.invalid/path',
    "See https://review er:synthetic-private-value@example.invalid/path",
    "https://reviewer:\nsynthetic-private-value\"tail@example.invalid/path",
    "https://reviewer:\nsynthetic-private-value'tail@example.invalid/path",
    '{"https://reviewer:synthetic-private-value@example.invalid": "label"}',
    'Recorded "change: {"url":"https://reviewer:synthetic-private-value@example.invalid"}',
    JSON.stringify({ url: "https://reviewer:synthetic-private-value\"tail@example.invalid" }),
    "const url = 'https://reviewer:synthetic-private-value@example.invalid';",
    `const value = "Basic ${encoded}";`
  ]) {
    for (const padding of ["", " ".repeat(9000)]) {
      const hidden = runtimePermissionPrompt({ kind: "write", fileName: "test.js", diff: padding + diff });
      assert.equal(hidden.canApprove, false);
      assert.equal(hidden.canUseFileTrust, false);
      assert.ok(hidden.blockedReasons.includes("sensitive-content"));
      assert.doesNotMatch(hidden.details, /synthetic-private-value/u);
      assert.equal(hidden.details.includes(encoded), false);
      if (diff.includes("\n+  :") || diff.startsWith('Recorded "change: headers.')) {
        const guarded = fixture();
        const id = randomUUID();
        guarded.bridge.receive({ ...hidden, id });
        assert.equal(guarded.requests[0].canApprove, false);
        assert.throws(() => guarded.bridge.respond(id, { action: "allow" }), /not available/u);
      }
    }
  }
  for (const question of ["Provide your authorization header", "What is your authorization?"]) {
    assert.throws(() => runtimeQuestionPrompt({ question }), /sensitive/u);
  }
  const oversized = runtimePermissionPrompt({
    kind: "write", fileName: "FeatureFlagsController.cs",
    diff: `using ${"Authorization".repeat(12000)};`
  });
  assert.deepEqual(oversized.blockedReasons, ["oversized"]);
  assert.equal(oversized.canUseFileTrust, true);
});

test("shell URL authorities retain credential checks across adjacent quoted segments", () => {
  const commands = [];
  commands.push('node inspect.mjs --url="https://reviewer:space synthetic-private-value@example.invalid/path"');
  commands.push("node inspect.mjs --url='https://reviewer:space synthetic-private-value@example.invalid/path'");
  commands.push("https://reviewer:space synthetic-private-value@example.invalid/path");
  commands.push('node inspect.mjs --url="https://review er:space synthetic-private-value@example.invalid/path"');
  commands.push("https://review er:space synthetic-private-value@example.invalid/path");
  commands.push(`node inspect.mjs --url="https://reviewer:synthetic-private-value":'suffix withspace@example.invalid'`);
  commands.push('node inspect.mjs --url="https://reviewer:space synthetic-private-value"@example.invalid/path');
  commands.push(`node inspect.mjs "https://reviewer:synthetic-private-value":'suffix withspace@example.invalid'`);
  commands.push('node inspect.mjs "https://reviewer:space synthetic-private-value"@example.invalid/path');
  commands.push('https://reviewer:space synthetic-private-value"tail@example.invalid/path');
  commands.push("See https://review er:synthetic-private-value@example.invalid/path");
  for (const delimiter of ["/\\", "\\\\", "/", "", "///"]) {
    commands.push(`https:${delimiter}reviewer:synthetic-private-value@example.invalid/path`);
    commands.push(`node inspect.mjs --url='https:${delimiter}reviewer:synthetic-private-value@example.invalid/path'`);
  }
  commands.push("https://reviewer:first@\nsynthetic-private-value@example.invalid/path");
  commands.push(String.raw`node inspect.mjs --url=https://reviewer:synthetic-private-value\@example.invalid/path`);
  commands.push(String.raw`node inspect.mjs --url=h\ttps://reviewer:synthetic-private-value@example.invalid/path`);
  commands.push(String.raw`URL=https://reviewer:synthetic-private-value\@example.invalid/path node inspect.mjs`);
  commands.push(String.raw`node inspect.mjs --source.url=https://reviewer:synthetic-private-value\@example.invalid/path`);
  commands.push('node inspect.mjs --url="https://reviewer:synthetic-private-\\\nvalue@example.invalid/path"');
  commands.push("node inspect.mjs ht\\\ntps://reviewer:synthetic-private-value@example.invalid/path");
  for (const quote of ['"', "'"]) {
    for (const suffix of [
      ":suffix@example.invalid",
      ':"suffix"@example.invalid',
      ":'suffix'@example.invalid",
      ':"suffix@example.invalid"',
      ':"suffix@tail@example.invalid"',
      ":suffix,\tcontinued@example.invalid"
    ]) {
      commands.push(`node inspect.mjs --url=${quote}https://reviewer:synthetic-private-value${quote}${suffix}`);
    }
  }
  commands.push('"https://reviewer:synthetic-private-value":suffix@example.invalid');
  for (const command of commands) {
    for (const text of [command, JSON.stringify(command), JSON.stringify(JSON.stringify(command))]) {
      assert.equal(safeRuntimeText(text), false, "Adjacent shell segments must not hide URL userinfo.");
    }
    const prompt = runtimePermissionPrompt({ kind: "shell", fullCommandText: command });
    assert.equal(prompt.canApprove, false);
    assert.equal(prompt.canUseFileTrust, false);
    assert.ok(prompt.blockedReasons.includes("sensitive-content"));
    assert.doesNotMatch(prompt.details, /synthetic-private-value/);
  }
  for (const command of [
    'node inspect.mjs --url="https://example.invalid" --owner="support@example.invalid"',
    'node inspect.mjs --url="https://example.invalid/path" --owner="support@example.invalid"',
    "node inspect.mjs --url=https://example.invalid:443 --owner=support@example.invalid",
    'node inspect.mjs "https://example.invalid" "support@example.invalid"',
    String.raw`node inspect.mjs --url='https:/\example.invalid/path' --owner='support@example.invalid'`,
    String.raw`node inspect.mjs --url='https:\\example.invalid/path' --owner='support@example.invalid'`,
    String.raw`node inspect.mjs --url=https://example.invalid\?q=value --owner=support@example.invalid`,
    String.raw`node inspect.mjs --url='https://example.invalid\path' --owner='support@example.invalid'`,
    `node inspect.mjs --url="https://example.invalid/path":'suffix withspace@example.invalid'`
  ]) {
    assert.equal(safeRuntimeText(command), true);
    assert.equal(runtimePermissionPrompt({ kind: "shell", fullCommandText: command }).canApprove, true);
  }
});

test("typed boolean authorization state is reviewable without exposing credential assignments", () => {
  for (const diff of [
    "bool operationAuthorization = false;",
    "private readonly bool hasAuthorization = true;",
    "bool\toperationAuthorization = false;",
    "\tbool operationAuthorization\t=\tfalse\t;",
    "class Example {\nbool operationAuthorization = false;\n}",
    "class Example {\r\n\tbool\toperationAuthorization = true;\r\n}"
  ]) {
    const prompt = runtimePermissionPrompt({ kind: "write", fileName: "PermissionExample.cs", diff });
    assert.equal(prompt.canApprove, true);
    assert.equal(prompt.canUseFileTrust, true);
    const state = fixture();
    state.bridge.receive({ ...prompt, id: randomUUID() });
    assert.equal(state.requests[0].canApprove, true);
    assert.match(state.requests[0].details, /bool/);
  }
  for (const diff of [
    'bool operationAuthorization = "synthetic-private-value";',
    "bool operationAuthorization = ReadValue();",
    "bool operationAuthorization: false;",
    "bool operationAuthorization = falseValue;",
    'bool operationAuthorization = false;\nAuthorization: synthetic-private-value',
    'bool operationAuthorization = false;\nconst token = "synthetic-private-value";',
    'bool\toperationAuthorization = false;\nAuthorization: synthetic-private-value',
    "string operationAuthorization = false;",
    "bool\toperationAuthorization = ReadValue();",
    "bool\\toperationAuthorization = false;",
    "\\nbool operationAuthorization = false;",
    JSON.stringify({ source: "bool\toperationAuthorization = false;", Authorization: "synthetic-private-value" }),
    'headers["Authorization"] = false;'
  ]) {
    const prompt = runtimePermissionPrompt({ kind: "write", fileName: "PermissionExample.cs", diff });
    assert.equal(prompt.canApprove, false);
    assert.equal(prompt.canUseFileTrust, false);
    assert.ok(prompt.blockedReasons.includes("sensitive-content"));
    assert.doesNotMatch(prompt.details, /synthetic-private-value/);
  }
});

test("empty Jest function properties remain reviewable without permitting authorization values", () => {
  for (const source of [
    "jest.mock('./access', () => ({ checkOperationAuthorizationAsync: jest.fn(), }));",
    "const access = { verifyAuthorization: jest.fn() };",
    "const access = {\n\tcheckAuthorization:\tjest.fn()\t,\n};",
    "const access = {\n\tcheckAuthorization: jest.fn()\n};",
    "const access = {\r\n\tcheckAuthorization: jest.fn()\r\n};"
  ]) {
    for (const padding of ["", " ".repeat(9000)]) {
      const prompt = runtimePermissionPrompt({ kind: "write", fileName: "src/access.test.ts", diff: padding + source });
      assert.equal(prompt.canUseFileTrust, true);
      assert.equal(prompt.canApprove, padding.length === 0);
      if (padding) { assert.deepEqual(prompt.blockedReasons, ["oversized"]); }
    }
  }
  for (const source of [
    "const headers = { Authorization: jest.fn() };",
    "const headers = { authorization: jest.fn() };",
    'const access = { checkAuthorization: jest.fn("synthetic-private-value") };',
    'const access = { checkAuthorization: jest.fn().mockReturnValue("synthetic-private-value") };',
    'const access = { checkAuthorization: jest.fn()\n.mockReturnValue("synthetic-private-value") };',
    "const access = { checkAuthorization: jest.fn(dynamicValue) };",
    "const checkAuthorization = jest.fn();",
    'const headers = { "checkAuthorization": "jest.fn()" };',
    'const access = { checkAuthorization: jest.fn(), Authorization: "synthetic-private-value" };',
    'const access = { checkAuthorization: jest.fn(), token: "synthetic-private-value" };',
    'const access = { checkAuthorization: jest.fn() }; headers.set("Authorization", "synthetic-private-value");'
  ]) {
    for (const padding of ["", " ".repeat(9000)]) {
      const prompt = runtimePermissionPrompt({ kind: "write", fileName: "src/access.test.ts", diff: padding + source });
      assert.equal(prompt.canApprove, false);
      assert.equal(prompt.canUseFileTrust, false);
      assert.ok(prompt.blockedReasons.includes("sensitive-content"));
      assert.doesNotMatch(prompt.details, /synthetic-private-value/);
    }
  }
});

test("report-only SDK resumes disable every tool and reject inherited broad approval", async () => {
  let resumed = false;
  await runCopilotSession({
    repository: "synthetic-repository", sessionId: randomUUID(), resume: true,
    prompt: "Correct only the retained report.", reportOnly: true, toolApprovalMode: "allow-all"
  }, {
    client: {
      async start() {},
      async resumeSession(_id, options) {
        resumed = true;
        assert.deepEqual(options.tools.availableTools, []);
        assert.equal(options.tools.search.enabled, false);
        assert.equal(options.tools.definitions, undefined);
        return {
          rpc: managedPolicyRpc(), on() {},
          async sendAndWait({ prompt }) {
            assert.equal(prompt, "Correct only the retained report.");
            for (const request of [
              { kind: "shell", fullCommandText: "git push" },
              { kind: "write", fileName: "source.js", diff: "new source" },
              { kind: "read", path: "source.js" },
              { kind: "mcp", serverName: "custom", toolName: "publish" }
            ]) {
              assert.deepEqual(await options.permissions.onRequest(request), { kind: "reject" });
              assert.equal((await options.hooks.onPreToolUse({
                toolName: request.kind, toolArgs: {}
              }, { sessionId: "synthetic-session" })).permissionDecision, "deny");
            }
          }
        };
      },
      async stop() { return []; }
    },
    ask() { assert.fail("Reporting correction must not ask for tool access."); },
    output() {}
  });
  assert.equal(resumed, true);
});

test("guided recovery denies only the exact request, never creates a grant and cannot be replayed", () => {
  const state = fixture();
  const request = { ...state.permission("x".repeat(8193)), automaticRecoveryAttempted: true };
  state.bridge.receive(request);
  assert.equal(state.requests[0].canRecover, true);
  assert.equal(state.requests[0].automaticRecoveryAttempted, true);
  assert.equal(runtimeConversationQuestion(state.requests[0]).automaticRecoveryAttempted, true);
  assert.throws(() => state.bridge.respond(request.id, { action: "allow", recover: true }), /not available/u);
  assert.throws(() => state.bridge.respond(request.id, { action: "deny", recover: true, scope: "all-tools" }), /not available/u);
  state.bridge.respond(request.id, { action: "deny", recover: true });
  assert.deepEqual(state.sent[0], { type: "response", id: request.id, action: "deny", recover: true });
  assert.throws(() => state.bridge.respond(request.id, { action: "deny", recover: true }), /stale/u);
  for (const change of [
    { automaticRecoveryAttempted: false }, { canRecover: undefined },
    { kind: "question" }, { canApprove: true }
  ]) {
    assert.throws(() => state.bridge.receive({ ...request, ...change, id: randomUUID() }), /invalid/u);
  }
  for (const source of [
    { kind: "read", path: ".auth/user.json" },
    { kind: "shell", fullCommandText: "x".repeat(8193), managedApprovalRequired: true },
    { kind: "shell", fullCommandText: "x".repeat(8193), requestSandboxBypass: true }
  ]) {
    const view = { ...runtimePermissionPrompt(source), id: randomUUID() };
    assert.equal(view.canRecover, undefined);
    state.bridge.receive(view);
    assert.throws(() => state.bridge.respond(view.id, { action: "deny", recover: true }), /not available/u);
  }
});

test("large-edit review metadata survives transport but cannot approve or replay the hidden operation", () => {
  const state = fixture();
  const view = runtimePermissionPrompt({ kind: "write", fileName: "Header.tsx", diff: "+".repeat(9000) });
  const request = { ...view, id: randomUUID(),
    sourceEditReview: { fileName: "Header.tsx", reviewCharacters: view.reviewCharacters } };
  state.bridge.receive(request);
  assert.deepEqual(state.requests[0].sourceEditReview, request.sourceEditReview);
  assert.doesNotMatch(state.requests[0].details, /\+{100}/u);
  assert.throws(() => state.bridge.respond(request.id, { action: "allow" }), /not available/u);
  state.bridge.respond(request.id, { action: "deny", recover: true });
  assert.equal(state.sent[0].action, "deny");
  assert.throws(() => state.bridge.respond(request.id, { action: "allow" }), /stale/u);
  for (const metadata of [
    null, { fileName: "..\\Header.tsx", reviewCharacters: 9000 },
    { fileName: "Header.tsx", reviewCharacters: 8192 },
    { fileName: "Header.tsx", reviewCharacters: 9000, diff: "Hidden source" }
  ]) {
    assert.throws(() => state.bridge.receive({ ...request, id: randomUUID(), sourceEditReview: metadata }),
      /Invalid|invalid/u);
  }
});

test("SDK automatically rejects one unreviewable operation for safe recovery before requiring manual review", async () => {
  let decisions = 0;
  const logs = [];
  await runCopilotSession({ repository: "synthetic-repository", prompt: "Recover safely.", toolApprovalMode: "allow-all" }, {
    output(_stream, text) { logs.push(text); },
    async ask(prompt) {
      decisions++;
      assert.equal(prompt.canRecover, true);
      assert.equal(prompt.canApprove, false);
      assert.equal(prompt.automaticRecoveryAttempted, true);
      assert.match(runtimeConversationQuestion({ ...prompt, id: randomUUID() }).message,
        /Automatic safe recovery was already attempted/u);
      return { action: "deny", recover: true };
    },
    client: {
      async start() {},
      async createSession(options) {
        return { rpc: managedPolicyRpc(), on() {}, async sendAndWait() {
          const first = await options.permissions.onRequest({
            kind: "write", fileName: "test.js", diff: 'const token = "synthetic-private-value";'
          });
          assert.equal(first.kind, "reject");
          assert.match(first.feedback, /FixLab rejected an unreviewable operation/u);
          assert.match(first.feedback, /Do not replay, encode, conceal, split or repackage/u);
          assert.ok(first.feedback.includes(NATIVE_RUNTIME_REVIEW_GUIDANCE));
          assert.equal(decisions, 0);
          assert.deepEqual(await options.permissions.onRequest({ kind: "shell", fullCommandText: "x".repeat(8193) }),
            { kind: "reject", feedback: PERMISSION_RECOVERY_GUIDANCE });
        } };
      },
      async stop() { return []; }
    }
  });
  assert.equal(decisions, 1);
  assert.match(logs.join(""), /one automatic safe recovery/u);
  assert.doesNotMatch(logs.join(""), /x{100}|synthetic-private-value/u);
  assert.match(PERMISSION_RECOVERY_GUIDANCE, /Do not replay, encode, conceal, split or repackage/u);
  assert.match(PERMISSION_RECOVERY_GUIDANCE, /Keep completed evidence and existing failures/u);
});

test("SDK never automatically recovers human denials or managed and sensitive-path decisions", async () => {
  let decisions = 0;
  const requests = [
    { kind: "shell", fullCommandText: "x".repeat(8193), managedApprovalRequired: true },
    { kind: "shell", fullCommandText: "x".repeat(8193), requestSandboxBypass: true },
    { kind: "read", path: ".auth/user.json" },
    { kind: "shell", fullCommandText: "npm test" },
    { kind: "shell", fullCommandText: "x".repeat(8193) }
  ];
  await runCopilotSession({ repository: "synthetic-repository", prompt: "Respect every denial." }, {
    output() {},
    async ask() { decisions++; return { action: "deny" }; },
    client: {
      async start() {},
      async createSession(options) {
        return { rpc: managedPolicyRpc(), on() {}, async sendAndWait() {
          for (const request of requests) {
            assert.deepEqual(await options.permissions.onRequest(request), { kind: "reject" });
          }
        } };
      },
      async stop() { return []; }
    }
  });
  assert.equal(decisions, requests.length);
});

test("runtime permission approval is exact, single-use and never session-wide", () => {
  const state = fixture();
  const first = state.permission();
  const second = state.permission("npm run build");
  state.bridge.receive(first);
  state.bridge.receive(second);
  assert.equal(state.requests.length, 2);
  assert.throws(() => state.bridge.respond(first.id, { action: "approve-for-session" }));
  assert.equal(state.requests.length, 2);
  state.bridge.respond(first.id, { action: "allow" });
  assert.deepEqual(state.sent, [{ type: "response", id: first.id, action: "allow" }]);
  assert.equal(state.requests[0].id, second.id);
  assert.throws(() => state.bridge.respond(first.id, { action: "allow" }), /stale/);
  state.bridge.respond(second.id, { action: "deny" });
  assert.equal(state.requests.length, 0);
});

test("Allow all transport requires an explicitly offered live capability", () => {
  const state = fixture();
  const ordinary = state.permission();
  state.bridge.receive(ordinary);
  assert.throws(() => state.bridge.respond(ordinary.id, { action: "allow", scope: "all-tools" }), /not available/);
  const offered = { ...state.permission(), canAllowAll: true };
  state.bridge.receive(offered);
  assert.throws(() => state.bridge.respond(offered.id, { action: "deny", scope: "all-tools" }), /not available/);
  state.bridge.respond(offered.id, { action: "allow", scope: "all-tools" });
  assert.equal(state.sent[0].scope, "all-tools");
  assert.throws(() => state.bridge.respond(offered.id, { action: "allow", scope: "all-tools" }), /stale/);
  assert.throws(() => state.bridge.receive({
    ...state.permission(), canApprove: false, canAllowAll: true
  }), /invalid/);
  assert.throws(() => state.bridge.receive({
    ...runtimeQuestionPrompt({ question: "Continue?" }), id: randomUUID(), canAllowAll: true
  }), /invalid/);
});

for (const selection of ["ask", "allow-all", "live-grant"]) {
  test(`SDK Allow all ${selection} preserves manual boundaries`, async () => {
    let options;
    let prompts = 0;
    const output = [];
    const routine = { kind: "shell", fullCommandText: "npm test" };
    const manual = [
      { ...routine, managedApprovalRequired: true },
      { ...routine, requestSandboxBypass: true },
      { ...routine, requestSandboxPermissive: true },
      { ...routine, sandboxPathGrant: { path: "synthetic" } },
      { ...routine, warning: "Review this warning" },
      { ...routine, hasWriteFileRedirection: true },
      { ...routine, canOfferSessionApproval: false },
      { kind: "read", path: ".auth/user.json" },
      { kind: "unsupported" },
      { kind: "shell", fullCommandText: 'git commit -m "Reviewed checkpoint"' }
    ];
    await runCopilotSession({
      repository: "synthetic-repository", prompt: "Synthetic tool-approval choices.",
      toolApprovalMode: selection === "allow-all" ? "allow-all" : "ask"
    }, {
      client: {
        async start() {},
        async createSession(value) {
          options = value;
          return {
            rpc: managedPolicyRpc(), on() {},
            async sendAndWait() {
              if (selection === "live-grant") {
                assert.deepEqual(await options.permissions.onRequest(routine), {
                  kind: "approve-once", approvedInteractively: true
                });
              }
              assert.deepEqual(await options.permissions.onRequest(routine), selection === "ask"
                ? { kind: "reject" } : { kind: "approve-once", approvedInteractively: false });
              for (const request of manual) {
                assert.deepEqual(await options.permissions.onRequest(request), { kind: "reject" });
              }
              await assert.rejects(options.interaction.onUserInputRequest({ question: "Complete normal sign-in?" }), /cancelled/);
            }
          };
        },
        async stop() { return []; }
      },
      async ask(request) {
        prompts++;
        if (selection === "live-grant" && prompts === 1) {
          assert.equal(request.canAllowAll, true);
          return { action: "allow", scope: "all-tools" };
        }
        if (prompts > (selection === "ask" ? 1 : selection === "live-grant" ? 1 : 0)) {
          assert.notEqual(request.canAllowAll, true);
        }
        return { action: "cancel" };
      },
      output: (stream, text) => output.push(text)
    });
    assert.equal(prompts, manual.length + 1 + (selection === "allow-all" ? 0 : 1));
    assert.equal(output.some((text) => text.includes("Applied the user's Allow all")), selection !== "ask");
  });
}

test("a live Allow all grant is never inherited by a replacement SDK executor", async () => {
  let launches = 0;
  let prompts = 0;
  const client = {
    async start() {},
    async createSession(options) {
      const launch = ++launches;
      return {
        rpc: managedPolicyRpc(), on() {},
        async sendAndWait() {
          const request = { kind: "shell", fullCommandText: "npm test" };
          assert.deepEqual(await options.permissions.onRequest(request), launch === 1
            ? { kind: "approve-once", approvedInteractively: true } : { kind: "reject" });
          if (launch === 1) {
            assert.deepEqual(await options.permissions.onRequest(request), {
              kind: "approve-once", approvedInteractively: false
            });
          }
        }
      };
    },
    async stop() { return []; }
  };
  const config = { repository: "synthetic-repository", prompt: "Synthetic executor lifetime." };
  const dependencies = {
    client, output() {},
    async ask() {
      return ++prompts === 1 ? { action: "allow", scope: "all-tools" } : { action: "deny" };
    }
  };
  await runCopilotSession(config, dependencies);
  await runCopilotSession(config, dependencies);
  assert.equal(prompts, 2);
});

test("SDK rejects invalid Allow all choices and unresolved managed policy before executing", async () => {
  let executions = 0;
  const client = {
    async start() {},
    async createSession() {
      return {
        rpc: managedPolicyRpc({ failClosed: true }), on() {},
        async sendAndWait() { executions++; }
      };
    },
    async stop() { return []; }
  };
  for (const toolApprovalMode of [true, null, {}, "all", "ALLOW-ALL"]) {
    await assert.rejects(runCopilotSession({ toolApprovalMode }, {
      client, ask() { throw new Error("No user request expected"); }, output() {}
    }), /toolApprovalMode/);
  }
  await assert.rejects(runCopilotSession({ toolApprovalMode: "allow-all" }, {
    client, ask() { throw new Error("No user request expected"); }, output() {}
  }), /Enterprise policy/);
  assert.equal(executions, 0);
});

test("structured SDK usage is monotonic, bounded and independent of rendered token summaries", () => {
  const previous = {
    inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 10, outputTokens: 5
  };
  const next = { inputTokens: 110, cachedInputTokens: 90, cacheWriteTokens: 12, outputTokens: 7 };
  assert.deepEqual(validateRuntimeUsage({ ...next, arbitrary: "Not retained" }, previous), {
    ...next, cacheReusePercent: 90 / 110 * 100
  });
  for (const value of [
    null, {}, { ...next, inputTokens: 99 }, { ...next, cachedInputTokens: 79 },
    { ...next, outputTokens: -1 }, { ...next, outputTokens: "7" },
    { ...next, inputTokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...next, cachedInputTokens: 111 }
  ]) {
    assert.throws(() => validateRuntimeUsage(value, previous), /structured/);
  }
});
test("sensitive, malformed and oversized permission details cannot be approved", () => {
  for (const request of [
    { kind: "shell", fullCommandText: "curl -H 'Authorization: Bearer not-a-real-test-token' https://example.invalid" },
    { kind: "shell", fullCommandText: "x".repeat(8193) },
    { kind: "shell" },
    { kind: "write", fileName: "example.txt" },
    { kind: "read", path: "e2e\\.auth\\user.json" },
    { kind: "write", fileName: ".env.local", diff: "Synthetic empty change" },
    { kind: "mcp", serverName: "example", toolName: "test", args: { password: "synthetic-private-value" } },
    { kind: "unknown" }
  ]) {
    const state = fixture();
    const view = { ...runtimePermissionPrompt(request), id: randomUUID() };
    assert.equal(view.canApprove, false);
    assert.doesNotMatch(view.details, /not-a-real-test-token|synthetic-private-value/);
    state.bridge.receive(view);
    assert.throws(() => state.bridge.respond(view.id, { action: "allow" }), /not available/);
    state.bridge.respond(view.id, { action: "deny" });
  }
});

test("permission views disclose sandbox escalation and managed human review", () => {
  const view = runtimePermissionPrompt({
    kind: "shell", fullCommandText: "npm test",
    requestSandboxBypass: true, requestSandboxPermissive: true,
    requestSandboxBypassReason: "The normal sandbox blocked this command.",
    managedApprovalRequired: true
  });
  const details = JSON.parse(view.details);
  assert.equal(details.sandboxBypass, true);
  assert.equal(details.sandboxPermissiveRetry, true);
  assert.equal(details.managedHumanApprovalRequired, true);
});

test("runtime questions preserve offered choices and enforce freeform policy", () => {
  const state = fixture();
  const request = {
    ...runtimeQuestionPrompt({
      question: "Authentication is required. Complete sign-in in the normal browser.",
      choices: ["Ready", "Stop"], allowFreeform: false
    }),
    id: randomUUID()
  };
  state.bridge.receive(request);
  assert.throws(() => state.bridge.respond(request.id, { action: "allow" }));
  assert.throws(() => state.bridge.respond(request.id, { action: "answer", answer: "Other" }));
  assert.throws(() => state.bridge.respond(request.id, { action: "answer", choice: -1 }));
  state.bridge.respond(request.id, { action: "answer", choice: 0 });
  assert.deepEqual(state.sent[0], {
    type: "response", id: request.id, action: "answer", answer: "Ready", wasFreeform: false
  });
  const freeform = { ...runtimeQuestionPrompt({ question: "Which scenario?" }), id: randomUUID() };
  state.bridge.receive(freeform);
  assert.throws(() => state.bridge.respond(freeform.id, { action: "answer", answer: "password=synthetic-only" }));
  state.bridge.respond(freeform.id, { action: "answer", answer: "Validate the selected scenario." });
  assert.equal(state.sent[1].wasFreeform, true);
});

test("runtime input rejects credential collection and malformed choices", () => {
  for (const request of [
    { question: "Please enter your password" },
    { question: "What is your password?" },
    { question: "Paste your MFA code" },
    ...["Enter your API key", "Enter your refresh token", "Enter your PIN",
      "Provide your API_key", "Paste your refresh_token", "Tell me your client secret",
      "Send your private key", "Enter\nyour PIN", "Provide your one-time password",
      "Your API key is required; paste it below.", `Enter ${"a".repeat(100)} then your refresh token`,
      "API key?", "Refresh token required to continue:", "PIN?", "API keys?", "Refresh tokens:", "Passcode?", "Credentials:"]
      .map((question) => ({ question })),
    { question: "Choose an option", choices: ["Enter your API key"] },
    { question: "Choose", choices: ["x".repeat(1001)] },
    { question: "Choose", choices: new Array(21).fill("Option") },
    { question: "Choose", choices: [], allowFreeform: false },
    { question: null }
  ]) {
    assert.throws(() => runtimeQuestionPrompt(request));
  }
});

test("runtime questions and replies allow credential-related test diagnostics without collecting credentials", () => {
  for (const question of [
    "Which password-reset test should I run?",
    "Should I run the API key validation tests?",
    "Which refresh token rotation spec reproduces the failure?"
  ]) {
    const state = fixture();
    const request = { ...runtimeQuestionPrompt({ question }), id: randomUUID() };
    state.bridge.receive(request);
    assert.equal(runtimeConversationQuestion(request).responseChannel, "conversation");
    for (const answer of [
      "PIN: 1234", "Refresh token: synthetic-value",
      "My PIN is 1234", "My password is synthetic-value", "My API keys are synthetic-values",
      "My authorization is synthetic-value", "My PIN for the DEV account is 1234",
      "The password for the test account is synthetic-value",
      "My API key used for DEV is synthetic-value", "The refresh token for DEV: synthetic-value",
      "My PIN associated with the DEV account is 1234",
      "The PIN assigned to my DEV account reads 1234"
    ]) {
      assert.throws(() => state.bridge.respond(request.id, { action: "answer", answer }), /non-sensitive/);
      assert.equal(state.sent.length, 0);
      assert.equal(state.requests.length, 1);
    }
    const answer = "The password reset test fails";
    state.bridge.respond(request.id, { action: "answer", answer });
    assert.equal(state.sent[0].answer, answer);
    assert.equal(state.sent[0].wasFreeform, true);
  }
  for (const question of [
    "Enter your API key for the validation test",
    "Provide the password reset test credentials"
  ]) {
    assert.throws(() => runtimeQuestionPrompt({ question }), /sensitive/);
  }
});

test("pending requests are bounded, cancelled on stop and never reusable", () => {
  const state = fixture();
  for (let index = 0; index < MAX_RUNTIME_REQUESTS; index++) {
    state.bridge.receive(state.permission());
  }
  assert.throws(() => state.bridge.receive(state.permission()), /excessive/);
  const id = state.requests[0].id;
  state.bridge.cancel();
  assert.equal(state.requests.length, 0);
  assert.equal(state.sent.length, MAX_RUNTIME_REQUESTS);
  assert.ok(state.sent.every((item) => item.action === "cancel"));
  assert.throws(() => state.bridge.respond(id, { action: "allow" }), /stale/);
});

test("invalid transport requests and disconnected requests fail closed", () => {
  const state = fixture();
  assert.throws(() => state.bridge.receive({ ...state.permission(), id: "../other" }));
  assert.throws(() => state.bridge.receive({ ...state.permission(), details: "password=synthetic-only" }));
  const request = state.permission();
  state.bridge.receive(request);
  assert.throws(() => state.bridge.receive(request));
  state.bridge.cancel(false);
  assert.equal(state.sent.length, 0);
  assert.equal(state.requests.length, 0);
});

for (const resume of [false, true]) {
  test(`SDK ${resume ? "resumed" : "fresh"} session waits for real permission and question responses`, async () => {
    const events = [];
    let config;
    let stopped = false;
    const session = {
      rpc: managedPolicyRpc(),
      on(listener) { events.push(listener); },
      async sendAndWait(input) {
        assert.equal(input.prompt, `Synthetic native-bridge scenario.\n\n${NATIVE_RUNTIME_REVIEW_GUIDANCE}`);
        const permission = await config.permissions.onRequest({
          kind: "shell", fullCommandText: "npm test", managedApprovalRequired: true
        });
        assert.deepEqual(permission, { kind: "approve-once", approvedInteractively: true });
        assert.deepEqual(await config.interaction.onUserInputRequest({
          question: "Continue the synthetic scenario?", choices: ["Continue", "Cancel"]
        }), { answer: "Continue", wasFreeform: false });
        events[0]({ type: "assistant.message_delta", data: { deltaContent: "Scenario complete." } });
      }
    };
    const client = {
      async start() {},
      async createSession(value) { assert.equal(resume, false); config = value; return session; },
      async resumeSession(id, value) { assert.equal(resume, true); assert.equal(id, "test-session"); config = value; return session; },
      async stop() { stopped = true; return []; }
    };
    const output = [];
    await runCopilotSession({
      sessionId: "test-session", repository: "test-repository", additionalDirs: ["reviewed-directory"],
      model: "hydrafusion", prompt: "Synthetic native-bridge scenario.", resume
    }, {
      client,
      ask: async (request) => request.kind === "permission"
        ? { action: "allow" }
        : { action: "answer", answer: "Continue", wasFreeform: false },
      output: (stream, text) => output.push({ stream, text })
    });
    assert.equal(stopped, true);
    assert.equal(config.agents.selected, "fixlab:fixlab");
    assert.equal(config.github.fetchManagedSettings, true);
    assert.deepEqual(config.tools.search, { enabled: true, deferThreshold: 1 });
    assert.deepEqual(config.tools.largeOutput, { enabled: true, maxSizeBytes: 8192 });
    assert.equal(config.events.streaming, true);
    assert.equal(config.tools.availableTools, undefined);
    assert.equal(config.tools.excludedTools, undefined);
    assert.equal(config.agents.definitions, undefined);
    assert.equal(config.systemMessage, undefined);
    assert.equal(config.model, "hydrafusion");
    assert.equal(config.experiments.enableExperimentalMode, true);
    assert.deepEqual(config.filesystem.additionalDirectories, ["reviewed-directory"]);
    assert.deepEqual(output, [{ stream: "stdout", text: "Scenario complete." }]);
  });

  test(`SDK ${resume ? "resumed" : "fresh"} session can await proposal review after denial without granting tool access`, async () => {
    let options;
    let stopped = false;
    let answerQuestion;
    let questionArrived;
    const waiting = new Promise((resolve) => { questionArrived = resolve; });
    const answer = new Promise((resolve) => { answerQuestion = resolve; });
    const decisions = [];
    const session = {
      rpc: managedPolicyRpc(), on() {},
      async sendAndWait({ prompt }) {
        assert.match(prompt, /canReviewPermissions is only a pending legacy folder-review indicator/u);
        assert.match(prompt, /non-executing proposal, not a permission grant/u);
        assert.match(prompt, /Respect every earlier denial/u);
        assert.deepEqual(await options.permissions.onRequest({
          kind: "shell", fullCommandText: "npm test", managedApprovalRequired: true
        }), { kind: "reject" });
        assert.deepEqual(await options.interaction.onUserInputRequest({
          question: "Review a non-executing proposal to use a different existing test?",
          choices: ["Review proposal", "Keep blocked"]
        }), { answer: "Review proposal", wasFreeform: false });
        assert.deepEqual(await options.permissions.onRequest({
          kind: "shell", fullCommandText: "npm run test:focused", managedApprovalRequired: true
        }), { kind: "reject" });
      }
    };
    const startSession = async (...args) => { options = args.at(-1); return session; };
    const run = runCopilotSession({
      sessionId: randomUUID(), repository: "synthetic-repository", resume,
      prompt: "Retained decision: the earlier command was denied; no legacy review is pending."
    }, {
      client: {
        async start() {}, createSession: startSession, resumeSession: startSession,
        async stop() { stopped = true; return []; }
      },
      async ask(request) {
        decisions.push(request.kind);
        if (request.kind === "permission") { return { action: "deny" }; }
        questionArrived();
        return answer;
      },
      output() {}
    });
    try {
      await Promise.race([waiting, run.then(() => assert.fail("The proposal question was never requested."))]);
      assert.equal(stopped, false);
      assert.deepEqual(decisions, ["permission", "question"]);
    } finally {
      answerQuestion({ action: "answer", answer: "Review proposal", wasFreeform: false });
      await run;
    }
    assert.deepEqual(decisions, ["permission", "question", "permission"]);
    assert.equal(stopped, true);
  });
}

test("SDK denial, cancelled questions and shutdown errors are not approvals", async () => {
  let stopped = false;
  const client = {
    async start() {},
    async createSession(config) {
      assert.deepEqual(await config.onPermissionRequest({ kind: "shell", fullCommandText: "npm test" }), { kind: "reject" });
      await assert.rejects(config.onUserInputRequest({ question: "Continue?" }), /cancelled/);
      return { rpc: managedPolicyRpc(), on() {}, async sendAndWait() {} };
    },
    async stop() { stopped = true; return [new Error("Synthetic cleanup failure")]; }
  };
  await assert.rejects(runCopilotSession({ prompt: "Test" }, {
    client, ask: async () => ({ action: "cancel" }), output() {}
  }), /shutdown failed/);
  assert.equal(stopped, true);
});

test("SDK output preserves final messages and cumulative usage on resume", async () => {
  let listener;
  const output = [];
  const usageSnapshots = [];
  const audit = [];
  const diagnostics = [];
  const client = {
    async start() {},
    async resumeSession() {
      return {
        rpc: managedPolicyRpc(),
        on(value) { listener = value; },
        async sendAndWait() {
          listener({ type: "tool.execution_start", data: {
            toolName: "rg", toolCallId: "sdk-search", arguments: { pattern: "private-query-sentinel" }
          } });
          listener({ type: "tool.execution_complete", data: {
            toolCallId: "sdk-search", success: true, result: { content: "private-result-sentinel" }
          } });
          listener({ type: "assistant.message", data: { content: "Final message without streaming." } });
          listener({ type: "assistant.usage", data: {
            inputTokens: 30, cacheReadTokens: 12, cacheWriteTokens: 5, outputTokens: 7
          } });
        }
      };
    },
    async stop() { return []; }
  };
  await runCopilotSession({
    resume: true,
    diagnostics: true,
    prompt: "Inspect this synthetic feature. token=synthetic-secret-value",
    usage: { inputTokens: 100, cachedInputTokens: 20, cacheWriteTokens: 3, outputTokens: 10 }
  }, {
    client, ask() {}, output: (stream, text) => output.push(text),
    onAudit: (event) => audit.push(event),
    onDiagnostic: event => diagnostics.push(event),
    onUsage(usage) { usageSnapshots.push(usage); }
  });
  assert.equal(output[0], "Final message without streaming.");
  assert.deepEqual(usageSnapshots.at(-1), {
    inputTokens: 130, cachedInputTokens: 32, cacheWriteTokens: 8, outputTokens: 17
  });
  assert.doesNotMatch(output.join(""), /Tokens\s+\u2191/);
  assert.deepEqual(audit.map(event => event.phase), ["started", "completed"]);
  assert.doesNotMatch(JSON.stringify(audit), /private-query-sentinel|private-result-sentinel/);
  assert.deepEqual(diagnostics.map(event => event.kind), ["prompt", "response"]);
  assert.equal(diagnostics[1].text, "[Unclassified diagnostic content omitted]");
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic-secret-value|private-query-sentinel|private-result-sentinel/);
  await runCopilotSession({ resume: true, prompt: "Default capture remains off." }, {
    client, ask() {}, output() {},
    onDiagnostic() { assert.fail("Diagnostics must not be emitted without opt-in."); }
  });
});

test("SDK extension discovery retains the official bootstrap within owned containment", async () => {
  const bootstrap = join(process.cwd(), "test-bootstrap.mjs");
  const entry = join(process.cwd(), "extension.mjs");
  const provider = extensionLaunchProvider(bootstrap);
  assert.deepEqual(await provider.resolve({ modulePath: entry }), {
    launch: { executable: process.execPath, args: [bootstrap], env: { EXTENSION_PATH: entry } }
  });
  await assert.rejects(provider.resolve({ modulePath: "relative-extension.mjs" }), /unsupported/);
  await assert.rejects(provider.resolve({ modulePath: join(process.cwd(), "extension.ps1") }), /unsupported/);
});

for (const resume of [false, true]) {
  test(`SDK ${resume ? "resumed" : "fresh"} session fails closed before prompting on unresolved enterprise policy`, async () => {
    for (const policy of [{}, { failClosed: true }, null]) {
      let stopped = false;
      const session = {
        rpc: managedPolicyRpc(policy),
        on() { assert.fail("Unresolved policy must block execution"); },
        async sendAndWait() { assert.fail("Unresolved policy must block execution"); }
      };
      const open = async (config) => {
        assert.equal(config.enableManagedSettings, true);
        return session;
      };
      const client = {
        async start() {},
        createSession: open,
        async resumeSession(id, config) { return open(config); },
        async stop() { stopped = true; return []; }
      };
      await assert.rejects(runCopilotSession({ resume }, {
        client, ask() { assert.fail("Local approval cannot override unresolved policy"); }, output() {}
      }));
      assert.equal(stopped, true);
    }

    let stopped = false;
    const open = async () => ({
      rpc: { managedSettings: { async get() { throw new Error("Policy service unavailable"); } } }
    });
    const client = {
      async start() {},
      createSession: open,
      resumeSession: open,
      async stop() { stopped = true; return []; }
    };
    await assert.rejects(runCopilotSession({ resume }, {
      client, ask() {}, output() {}
    }), /Policy service unavailable/);
    assert.equal(stopped, true);
  });
}

for (const mode of ["playwright-only", "validate-only", "fix-and-validate"]) {
test(`oversized ${mode} resumes compact retained history once before executing, preserving safety and usage`, async () => {
      for (const messagesTokenCount of [24000, 24001]) {
        const calls = [];
        let listener;
        const output = [];
        const usageSnapshots = [];
        const session = {
          rpc: {
            ...managedPolicyRpc(),
            model: { async getCurrent() { return { modelId: "synthetic-model" }; } },
            metadata: { async recomputeContextTokens(value) {
              assert.deepEqual(value, { modelId: "synthetic-model" });
              return { messagesTokenCount };
            } },
            history: { async compact(value) {
              calls.push("compact");
              assert.match(value.customInstructions, /denied and pending permissions/);
              assert.match(value.customInstructions, /Never include credentials/);
              listener({ type: "assistant.usage", data: { inputTokens: 100, outputTokens: 10 } });
              return { success: true, tokensRemoved: 18000 };
            } }
          },
          on(value) { listener = value; },
          async sendAndWait() { calls.push("send"); }
        };
        const client = {
          async start() {},
          async resumeSession(id, options) {
            assert.equal(options.github.fetchManagedSettings, true);
            assert.deepEqual(options.state.infiniteSessions, {
              enabled: true, backgroundCompactionThreshold: 0.25, bufferExhaustionThreshold: 0.4
            });
            return session;
          },
          async stop() { calls.push("stop"); return []; }
        };
        await runCopilotSession({
          mode, resume: true, usage: { inputTokens: 500 }
        }, { client, ask() { assert.fail("Compaction cannot grant permission"); },
          output(stream, text) { output.push(text); },
          onUsage(usage) { usageSnapshots.push(usage); } });
        assert.deepEqual(calls, messagesTokenCount > 24000
          ? ["compact", "send", "stop"] : ["send", "stop"]);
        if (messagesTokenCount > 24000) {
          assert.match(output.join(""), /18000 context tokens removed/);
        }
        assert.equal(usageSnapshots.at(-1).inputTokens, messagesTokenCount > 24000 ? 600 : 500);
        assert.doesNotMatch(output.join(""), /Tokens\s+\u2191/);
      }
    });
}

    test("browser resume blocks on failed compaction without clearing history or sending the job", async () => {
      for (const result of [
        { success: false, tokensRemoved: 0 }, { success: true, tokensRemoved: 0 }
      ]) {
        let stopped = false;
        const client = {
          async start() {},
          async resumeSession() {
            return {
              on() {},
              rpc: {
                ...managedPolicyRpc(),
                model: { async getCurrent() { return { modelId: "synthetic-model" }; } },
                metadata: { async recomputeContextTokens() { return { messagesTokenCount: 80000 }; } },
                history: { async compact() { return result; } }
              },
              async sendAndWait() { assert.fail("Failed compaction must not send a prompt"); }
            };
          },
          async stop() { stopped = true; return []; }
        };
        await assert.rejects(runCopilotSession({ mode: "playwright-only", resume: true }, {
          client, ask() {}, output() {}
        }), /could not be compacted/);
        assert.equal(stopped, true);
      }
    });

test("scoped grants require the offered permission scope and remain outside pending-only batches", () => {
  const state = fixture();
  const request = { ...state.permission(), grantScope: "exact-test-command" };
  state.bridge.receive(request);
  assert.throws(() => state.bridge.respond(request.id, { action: "allow", scope: "repository-reads" }), /not available/);
  assert.throws(() => state.bridge.respond(request.id, { action: "deny", scope: request.grantScope }), /not available/);
  state.bridge.respond(request.id, { action: "allow", scope: request.grantScope });
  assert.deepEqual(state.sent[0], {
    type: "response", id: request.id, action: "allow", scope: "exact-test-command"
  });
  const ordinary = state.permission();
  state.bridge.receive(ordinary);
  assert.throws(() => state.bridge.respond(ordinary.id, { action: "allow", scope: "exact-test-command" }), /not available/);
  state.bridge.respond(ordinary.id, { action: "allow" });
  assert.equal(state.sent[1].scope, undefined);
  assert.throws(() => state.bridge.receive({
    ...state.permission(), grantScope: "all-tools"
  }), /invalid/);
});

for (const inputTokenLimit of [0, 129, 130, 131]) {
  test(`SDK cumulative input ceiling ${inputTokenLimit} includes cached input and preserves exact usage`, async () => {
    let listener;
    let stopped = false;
    let sent = false;
    const output = [];
    const usageSnapshots = [];
    const client = {
      async start() {},
      async createSession(options) {
        assert.deepEqual(options.state.infiniteSessions, {
          enabled: true, backgroundCompactionThreshold: 0.25, bufferExhaustionThreshold: 0.4
        });
        return {
          rpc: managedPolicyRpc(),
          on(value) { listener = value; },
          async sendAndWait() {
            sent = true;
            listener({ type: "assistant.usage", data: {
              inputTokens: 30, cacheReadTokens: 25, cacheWriteTokens: 5, outputTokens: 7
            } });
            if (inputTokenLimit && inputTokenLimit <= 130) {
              return new Promise(() => {});
            }
          }
        };
      },
      async stop() { stopped = true; return []; }
    };
    const run = runCopilotSession({
      inputTokenLimit, mode: "fix-and-validate",
      usage: { inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 3, outputTokens: 10 }
    }, {
      client, ask() {}, output(stream, text) { output.push(text); },
      onUsage(usage) { usageSnapshots.push(usage); }
    });
    if (inputTokenLimit && inputTokenLimit <= 130) {
      await assert.rejects(run, (error) => error.code === "INPUT_TOKEN_LIMIT");
    } else {
      await run;
    }
    assert.equal(sent, true);
    assert.equal(stopped, true);
    assert.deepEqual(usageSnapshots.at(-1), {
      inputTokens: 130, cachedInputTokens: 105, cacheWriteTokens: 8, outputTokens: 17
    });
    assert.doesNotMatch(output.join(""), /Tokens\s+\u2191/);
  });
}

test("SDK exhausted resumed budgets block before opening a runtime and invalid ceilings fail explicitly", async () => {
  const client = {
    start() { assert.fail("An exhausted budget must not open a runtime"); },
    async stop() { return []; }
  };
  await assert.rejects(runCopilotSession({
    resume: true, inputTokenLimit: 100, usage: { inputTokens: 100 }
  }, { client, ask() {}, output() {} }), (error) => error.code === "INPUT_TOKEN_LIMIT");
  for (const inputTokenLimit of [-1, 1.5, "100", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(runCopilotSession({ inputTokenLimit }, {
      client, ask() {}, output() {}
    }), /non-negative safe integer/);
  }
});

test("compaction usage counts toward the ceiling before any continuation is sent", async () => {
  let listener;
  const output = [];
  const usageSnapshots = [];
  const client = {
    async start() {},
    async resumeSession() {
      return {
        on(value) { listener = value; },
        rpc: {
          ...managedPolicyRpc(),
          metadata: { async recomputeContextTokens() { return { messagesTokenCount: 80000 }; } },
          history: { async compact() {
            listener({ type: "assistant.usage", data: { inputTokens: 110, cacheReadTokens: 90 } });
            return { success: true, tokensRemoved: 60000 };
          } }
        },
        async sendAndWait() { assert.fail("An exhausted compacted session cannot continue"); }
      };
    },
    async stop() { return []; }
  };
  await assert.rejects(runCopilotSession({
    resume: true, mode: "validate-only", inputTokenLimit: 200, usage: { inputTokens: 100 }
  }, {
    client, ask() {}, output(stream, text) { output.push(text); },
    onUsage(usage) { usageSnapshots.push(usage); }
  }),
  (error) => error.code === "INPUT_TOKEN_LIMIT");
  assert.deepEqual(usageSnapshots.at(-1), {
    inputTokens: 210, cachedInputTokens: 90, cacheWriteTokens: 0, outputTokens: 0
  });
  assert.doesNotMatch(output.join(""), /Tokens\s+\u2191/);
});

test("a pending human permission is not approved after the input ceiling is reached", async () => {
  let listener;
  let respond;
  let permission;
  const client = {
    async start() {},
    async createSession(options) {
      return {
        rpc: managedPolicyRpc(),
        on(value) { listener = value; },
        async sendAndWait() {
          permission = options.permissions.onRequest({ kind: "shell", fullCommandText: "npm test" });
          listener({ type: "assistant.usage", data: { inputTokens: 100 } });
          await permission;
        }
      };
    },
    async stop() {
      respond({ action: "allow" });
      return [];
    }
  };
  await assert.rejects(runCopilotSession({ inputTokenLimit: 100 }, {
    client, ask() { return new Promise((resolve) => { respond = resolve; }); }, output() {}
  }), (error) => error.code === "INPUT_TOKEN_LIMIT");
  assert.deepEqual(await permission, { kind: "reject" });
});
