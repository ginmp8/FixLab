import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { join } from "node:path";
import { setupPath } from "./repository-setup.js";
import { retainedAuditCommand, retainedExecutionAudit } from "./execution-audit.js";

const maxBytes = 256 * 1024;
const maxEvents = 1000;
const maxJobs = 20;
const identity = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const DIAGNOSTIC_NOTICE =
  "Opt-in structured diagnostic evidence, not a complete transcript or security audit. " +
  "Prompt and assistant text is omitted unless it is a complete allowlisted command. Other command arguments, raw tool responses, " +
  "source/code blocks, browser state, private URLs, hidden reasoning and uncaptured history are omitted. " +
  "Review the local archive before sharing. Capture is bounded to 1000 events and 256 KiB per job.";

export function diagnosticText(value) {
  if (typeof value !== "string" || value.length > 65536) {
    return "[Oversized or unavailable content omitted]";
  }
  return retainedAuditCommand(value) ?? "[Unclassified diagnostic content omitted]";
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

function diagnosticIdentifier(value, kind) {
  if (kind === "stage" && /^(?:intake|diagnosis|reproduce|fix|review|local-stack|live-test|pr)$/u.test(value)) {
    return value;
  }
  return `${kind}-${createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 16)}`;
}

export function buildDiagnosticBundle(repository, job, protectedPaths = []) {
  const { path } = capturePath(repository, job.id, false);
  const data = readCapture(path, job.id, repository, protectedPaths);
  const status = value => ["pending", "running", "passed", "failed", "blocked", "skipped", "deferred",
    "not-run", "not-required", "held", "queued", "cancelled"].includes(value) ? value : "unverified";
  const checks = {
    stages: Object.entries(job.stages ?? {}).slice(0, 20).map(([id, stage]) => ({
      name: diagnosticIdentifier(id, "stage"), status: status(stage.status), message: diagnosticText(stage.message ?? "")
    })),
    gates: (job.validationSession?.summary()?.gates ?? job.validation?.gates ?? []).slice(0, 100).map(gate => ({
      name: diagnosticIdentifier(gate.id, "gate"), status: status(gate.status), message: diagnosticText(gate.message ?? "")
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
