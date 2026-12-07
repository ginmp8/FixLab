import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { safeRuntimeText } from "./runtime-requests.js";

const maxEvents = 120;
const maxBytes = 12 * 1024;
const safeCommand = /^(?:npm (?:test|run [A-Za-z][A-Za-z0-9:_-]{0,48})|(?:pnpm|yarn) (?:test|build)|dotnet (?:test|build)|node --test|npx playwright test)$/;
const privatePart = /auth|credential|secret|password|passwd|token|cookie|storage.?state|private|environment|appsettings/i;
const sourceExtension = /\.(?:[cm]?[jt]sx?|cs|md|mdx|html|css|scss|fs|vb|go|rs|py|sh|ps1)$/i;
export const AUDIT_NOTICE = "Actual native SDK tool events only, not assistant reasoning or a complete system audit. Command arguments, raw results, diffs, private paths and browser state are omitted. Historical path hints that are no longer safe are omitted without removing their events. At most four permitted source paths per event are retained. Requested edits are not confirmed changes; only SDK committed-edit metadata confirms file changes.";

function relativeSourcePath(value, repository) {
  if (typeof value !== "string" || value.length > 512 ||
      !safeRuntimeText(value, 512) || /[\u0000-\u001f*?]/u.test(value)) {
    return null;
  }
  const absolute = resolve(repository, value.replaceAll("\\", sep).replaceAll("/", sep));
  const path = relative(repository, absolute);
  if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`) ||
      path.includes(":") || path.length > 180 || !sourceExtension.test(path)) {
    return null;
  }
  return path;
}

function sourcePath(value, repository, protectedPaths) {
  const path = relativeSourcePath(value, repository);
  if (!path) { return null; }
  const absolute = resolve(realpathSync(repository), path);
  if (path.split(sep).some((part) => (part.startsWith(".") && part !== ".github") ||
      privatePart.test(part) ||
      /^(?:node_modules|vendor|bin|obj|dist|build|artifacts|test-results|playwright-report)$/i.test(part))) {
    return null;
  }
  if (protectedPaths.some((root) => {
    const suffix = relative(root, absolute);
    return !suffix || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
  })) {
    return null;
  }
  let parent = repository;
  for (const part of path.split(sep)) {
    parent = resolve(parent, part);
    try {
      if (lstatSync(parent).isSymbolicLink()) { return null; }
    } catch (error) {
      if (error.code === "ENOENT") { break; }
      if (["EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(error.code)) { return null; }
      throw error;
    }
  }
  return path;
}

function paths(values, repository, protectedPaths) {
  return [...new Set(values.slice(0, 8)
    .map((value) => sourcePath(value, repository, protectedPaths)).filter(Boolean))].slice(0, 4);
}

export function auditToolEvent(event, repository, protectedPaths = []) {
  if (!["tool.execution_start", "tool.execution_complete"].includes(event?.type)) {
    return null;
  }
  const data = event.data;
  if (typeof data?.toolCallId !== "string" || !data.toolCallId || data.toolCallId.length > 256) {
    throw new Error("SDK audit event has no bounded tool-call identity.");
  }
  const completed = event.type === "tool.execution_complete";
  const args = data.arguments ?? {};
  const requested = [args.path, args.fileName, args.file_path, args.filePath,
    ...(Array.isArray(args.paths) ? args.paths.slice(0, 8) : [])];
  const edited = Array.isArray(data.fileEdits) ? data.fileEdits.slice(0, 8).map((edit) => edit.path) : [];
  const tool = typeof data.toolName === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(data.toolName) &&
    safeRuntimeText(data.toolName, 80) ? data.toolName : "tool";
  return {
    id: createHash("sha256").update(data.toolCallId).digest("hex").slice(0, 32),
    timestamp: new Date().toISOString(),
    phase: completed ? "completed" : "started",
    tool,
    status: completed ? data.success === true ? "succeeded" : data.success === false ? "failed" : "unverified" : "running",
    paths: paths(completed ? edited : requested, repository, protectedPaths),
    committedEdits: completed && edited.length > 0,
    command: typeof args.command === "string" && safeCommand.test(args.command) &&
      safeRuntimeText(args.command, 120) && !privatePart.test(args.command) ? args.command : null,
    detailsOmitted: true
  };
}

function validateAuditMetadata(value, repository) {
  const keys = ["id", "timestamp", "phase", "tool", "status", "paths", "committedEdits", "command", "detailsOmitted"];
  if (!value || Object.keys(value).some((key) => !keys.includes(key)) ||
      !/^[a-f0-9]{32}$/.test(value.id) ||
      typeof value.timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.timestamp) ||
      !Number.isFinite(Date.parse(value.timestamp)) ||
      !["started", "completed"].includes(value.phase) ||
      typeof value.tool !== "string" || !/^[A-Za-z0-9_.:-]{1,80}$/.test(value.tool) ||
      !safeRuntimeText(value.tool, 80) ||
      !["running", "succeeded", "failed", "unverified"].includes(value.status) ||
      (value.phase === "started") !== (value.status === "running") ||
      !Array.isArray(value.paths) || value.paths.length > 4 ||
      value.paths.some((path) => typeof path !== "string" || relativeSourcePath(path, repository) !== path) ||
      typeof value.committedEdits !== "boolean" || (value.committedEdits && value.phase !== "completed") ||
      !(value.command === null || (typeof value.command === "string" &&
        safeCommand.test(value.command) && safeRuntimeText(value.command, 120) && !privatePart.test(value.command))) ||
      value.detailsOmitted !== true) {
    throw new Error("Invalid or unsafe execution audit metadata; raw arguments and results are not accepted.");
  }
  return { ...value, paths: [...value.paths] };
}

export function validateAuditEvent(value, repository, protectedPaths = []) {
  const event = validateAuditMetadata(value, repository);
  if (event.paths.some((path) => sourcePath(path, repository, protectedPaths) !== path)) {
    throw new Error("Invalid or unsafe execution audit metadata; raw arguments and results are not accepted.");
  }
  return event;
}

export function appendAuditEvent(audit, value, repository, protectedPaths = []) {
  const event = validateAuditEvent(value, repository, protectedPaths);
  const start = event.phase === "completed"
    ? audit.events.findLast((item) => item.id === event.id && item.phase === "started") : null;
  if (start) {
    event.tool = start.tool;
    event.command = start.command;
  }
  audit.events.push(event);
  while (audit.events.length > maxEvents || Buffer.byteLength(JSON.stringify(audit.events)) > maxBytes) {
    audit.events.shift();
    audit.dropped += 1;
  }
}

export function retainedExecutionAudit(value, repository, protectedPaths = []) {
  if (value === undefined || value === null) {
    return { events: [], dropped: 0 };
  }
  if (!Array.isArray(value.events) || value.events.length > maxEvents ||
      !Number.isSafeInteger(value.dropped) || value.dropped < 0 ||
      Buffer.byteLength(JSON.stringify(value)) > maxBytes + 128) {
    throw new Error("Stored execution audit exceeds its metadata limits.");
  }
  return {
    events: value.events.map((event) => {
      const retained = validateAuditMetadata(event, repository);
      retained.paths = retained.paths.filter((path) => sourcePath(path, repository, protectedPaths) === path);
      return retained;
    }),
    dropped: value.dropped
  };
}
