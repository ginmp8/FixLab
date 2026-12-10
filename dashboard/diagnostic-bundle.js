import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { join } from "node:path";
import { createCommandOutputRedactor } from "../bin/structured-command.js";
import { setupPath } from "./repository-setup.js";
import { retainedAuditCommand, retainedExecutionAudit } from "./execution-audit.js";
import { safeRuntimeText } from "./runtime-requests.js";

const maxBytes = 256 * 1024;
const maxEvents = 1000;
const maxJobs = 20;
const identity = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const DIAGNOSTIC_NOTICE =
  "Opt-in redacted diagnostic excerpts, not a complete transcript or security audit. " +
  "Only allowlisted command lines are retained. Other command arguments, raw tool responses, " +
  "source/code blocks, browser state, private URLs, hidden reasoning and uncaptured history are omitted. " +
  "Review the local archive before sharing. Capture is bounded to 1000 events and 256 KiB per job.";

export function diagnosticText(value) {
  if (typeof value !== "string" || value.length > 65536) {
    return "[Oversized or unavailable content omitted]";
  }
  if (/\\(?:u[0-9a-f]{4}|x[0-9a-f]{2})/iu.test(value)) {
    return "[Encoded content omitted]";
  }
  if (/<\s*\/?\s*(?:pre|code)\b/iu.test(value)) {
    return "[HTML code content omitted]";
  }
  if (/[\t\r\n]/u.test(value) &&
      /(?:https?|wss?):\/\/|\[URL omitted\]/iu.test(value.replace(/[\t\r\n]/gu, ""))) {
    return "[URL-containing content omitted]";
  }
  const lines = [];
  const redactor = createCommandOutputRedactor(line => lines.push(line));
  let fence = null;
  for (const line of value.split(/\r?\n/u)) {
    const markdown = line.replace(/^(?:(?: {0,3}>[ \t]?)|(?: {0,3}(?:[-+*]|\d+[.)])[ \t]))+/u, "");
    const marker = /^\s*(`{3,}|~{3,})/u.exec(markdown)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && markdown.trim() === marker) {
        fence = null;
      }
      continue;
    }
    if (marker) {
      fence = marker;
      redactor.write("[Code block omitted]");
      continue;
    }
    redactor.write(/^(?: {4}| {0,3}\t)/u.test(markdown) ? "[Code block omitted]" : line);
  }
  redactor.finish();
  const excerpt = lines.join("\n");
  if (!retainedAuditCommand(excerpt) && (
      /`|(?:^|\s)--?[a-z][a-z0-9-]*(?:[=\s]|$)|(?:^|\s)(?:\.{1,2}[\\/]|[a-z]:[\\/]|\/[a-z])/iu.test(excerpt) ||
      /\b(?:ran|run|running|executed?|executing|invoked?|invoking|command|shell)\b/iu.test(excerpt) ||
      /\b(?:node|npm|npx|pnpm|yarn|dotnet|python[\d.]*|pip[\d.]*|pwsh|powershell|cmd|bash|sh|curl|wget|git|gh|az|docker|kubectl)\s+\S/iu.test(excerpt) ||
      /\b[\w.-]+\.(?:[cm]?js|py|ps1|sh|bat|cmd|exe)(?:\s|$)/iu.test(excerpt))) {
    return "[Command-bearing content omitted]";
  }
  const cleaned = excerpt
    .replace(/(?:[{}]|\[(?=\s*(?:[{"'0-9]|true\b|false\b|null\b))|\b(?:cookies|origins|localStorage|sessionStorage|storageState)\s*["']?\s*:)[\s\S]*$/iu,
      "[Structured or private-state content omitted]")
    .replace(/```[\s\S]*?(?:```|$)/gu, "[Code block omitted]")
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/giu, "[URL omitted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "[Identity omitted]")
    .replace(/(?:[A-Z]:[\\/]|\\\\|\/(?:home|Users|tmp|var|etc)\/)[^\s"'<>]+/giu, "[Local path omitted]")
    .replace(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/giu, "[Identifier omitted]")
    .split("\n").map(line =>
      /^\s*[{[<]/u.test(line) && !/^\[(?:REDACTED|Code block omitted|URL omitted|Identity omitted|Local path omitted|Identifier omitted)\]/u.test(line) ||
      /(?:^|[\s/\\])(?:\.auth|\.env|\.ssh|\.azure|\.edge-profile)(?:[.\s/\\]|$)|storageState|appsettings/iu.test(line)
        ? "[Structured or private-state content omitted]" : line)
    .join("\n");
  if (!safeRuntimeText(cleaned, 65536)) { return "[Sensitive content omitted]"; }
  return cleaned.length > 4096 ? `${cleaned.slice(0, 4000)}\n[Content truncated]` : cleaned;
}

export function validateDiagnosticEvent(value) {
  if (!value || Object.keys(value).some(key => !["kind", "text"].includes(key)) ||
      !["prompt", "response"].includes(value.kind) ||
      typeof value.text !== "string" || value.text.length > 4096) {
    throw new Error("Invalid diagnostic excerpt; only bounded prompt and response text is accepted.");
  }
  return { kind: value.kind, text: diagnosticText(value.text) };
}

function directory(repository, create) {
  const git = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
    cwd: repository, encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 65536
  });
  if (git.status !== 0 || !git.stdout.trim()) {
    throw new Error("Diagnostic capture requires an existing Git checkout.");
  }
  const root = realpathSync.native(git.stdout.trim());
  const path = setupPath(root, join("fixlab", "diagnostics"));
  if (create) { mkdirSync(path, { recursive: true, mode: 0o700 }); }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() ||
      (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("Diagnostic storage must be a private regular directory.");
  }
  return { root: path, gitRoot: root };
}

function capturePath(repository, jobId, create) {
  if (typeof jobId !== "string" || !identity.test(jobId)) {
    throw new Error("Diagnostics require an exact job identity.");
  }
  const { root, gitRoot } = directory(repository, create);
  return { root, gitRoot, path: setupPath(root, `${jobId}.json`) };
}

function readCapture(path, jobId, repository, protectedPaths) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maxBytes + 1024 ||
      (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("Diagnostic capture is not a private bounded regular file.");
  }
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!data || Object.keys(data).some(key => !["version", "jobId", "createdAt", "events", "dropped"].includes(key)) ||
      data.version !== 1 || data.jobId !== jobId ||
      typeof data.createdAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(data.createdAt) ||
      !Number.isFinite(Date.parse(data.createdAt)) ||
      !Array.isArray(data.events) || data.events.length > maxEvents ||
      !Number.isSafeInteger(data.dropped) || data.dropped < 0) {
    throw new Error("Diagnostic capture has invalid metadata.");
  }
  data.events = data.events.map(event => {
    if (!event || Object.keys(event).some(key => !["timestamp", "kind", "text", "audit"].includes(key)) ||
        typeof event.timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(event.timestamp) ||
        !Number.isFinite(Date.parse(event.timestamp))) {
      throw new Error("Diagnostic capture has invalid event metadata.");
    }
    if (event.kind === "tool" && !Object.hasOwn(event, "text")) {
      const audit = retainedExecutionAudit({ events: [event.audit], dropped: 0 }, repository, protectedPaths).events[0];
      return { timestamp: event.timestamp, kind: "tool", audit };
    }
    if (Object.hasOwn(event, "audit")) { throw new Error("Invalid diagnostic event fields."); }
    return { timestamp: event.timestamp, ...validateDiagnosticEvent({ kind: event.kind, text: event.text }) };
  });
  return data;
}

export function createDiagnosticCapture(repository, jobId, protectedPaths = []) {
  const { root, gitRoot, path } = capturePath(repository, jobId, true);
  let data;
  try { data = readCapture(path, jobId, repository, protectedPaths); }
  catch (error) {
    if (error.code !== "ENOENT") { throw error; }
    if (readdirSync(root).length >= maxJobs) {
      throw new Error("Diagnostic storage contains 20 captures. Review and archive them before enabling another job.");
    }
    data = { version: 1, jobId, createdAt: new Date().toISOString(), events: [], dropped: 0 };
  }
  const persist = () => {
    setupPath(gitRoot, join("fixlab", "diagnostics", `${jobId}.json`));
    const temporary = setupPath(root, `${jobId}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      renameSync(temporary, path);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") { throw error; } }
    }
  };
  persist();
  return {
    record(value) {
      const event = value.kind === "tool"
        ? { kind: "tool", audit: retainedExecutionAudit({ events: [value.audit], dropped: 0 },
          repository, protectedPaths).events[0] }
        : validateDiagnosticEvent(value);
      data.events.push({ timestamp: new Date().toISOString(), ...event });
      while (data.events.length > maxEvents || Buffer.byteLength(JSON.stringify(data)) > maxBytes) {
        data.events.shift();
        data.dropped += 1;
      }
      persist();
    }
  };
}

function zip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const bytes = Buffer.from(content);
    const filename = Buffer.from(name);
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) { crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    header.copy(index, 6, 4, 30);
    index.writeUInt32LE(offset, 42);
    local.push(header, filename, bytes);
    central.push(index, filename);
    offset += header.length + filename.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((size, part) => size + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

export function buildDiagnosticBundle(repository, job, protectedPaths = []) {
  const { path } = capturePath(repository, job.id, false);
  const data = readCapture(path, job.id, repository, protectedPaths);
  const status = value => ["pending", "running", "passed", "failed", "blocked", "skipped", "deferred",
    "not-run", "not-required", "held", "queued", "cancelled"].includes(value) ? value : "unverified";
  const checks = {
    stages: Object.entries(job.stages ?? {}).slice(0, 20).map(([id, stage]) => ({
      name: diagnosticText(id), status: status(stage.status), message: diagnosticText(stage.message ?? "")
    })),
    gates: (job.validationSession?.summary()?.gates ?? job.validation?.gates ?? []).slice(0, 100).map(gate => ({
      name: diagnosticText(gate.id), status: status(gate.status), message: diagnosticText(gate.message ?? "")
    }))
  };
  return zip([
    ["manifest.json", JSON.stringify({ version: 1, jobId: job.id, createdAt: data.createdAt,
      exportedAt: new Date().toISOString(), notice: DIAGNOSTIC_NOTICE, droppedEvents: data.dropped,
      capturedEvents: data.events.length,
      unavailable: ["Events before opt-in", "Raw tool response bodies and source contents",
        "Non-allowlisted command arguments", "Native CLI debug/session archives",
        "Screenshots, browser state, hidden reasoning and application payloads"] }, null, 2)],
    ["events.jsonl", data.events.map(event => JSON.stringify(event)).join("\n") + "\n"],
    ["validation.json", JSON.stringify(checks, null, 2)]
  ]);
}
