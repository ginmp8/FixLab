import { randomUUID } from "node:crypto";

export const MAX_RUNTIME_REQUESTS = 8;
export const MAX_RUNTIME_FRAME_BYTES = 1024 * 1024;
export function validateToolApprovalMode(value = "ask") {
  if (!["ask", "allow-all"].includes(value)) {
    throw new Error("toolApprovalMode must be ask or allow-all.");
  }
  return value;
}
const secret = /bearer\s|(?:password|passwd|secret|token|cookie|api[_-]?key)\s*["':=]|(?:account[-_ \t]?key|access[-_ \t]?key)\s*["']?\s*[:=]|(?:gh[pousr]_|github_pat_|eyJ)[A-Za-z0-9_-]{16,}|[?&](?:sig|code|key|access_token|client_secret)=|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const credentialAssignment = /(?<![\w-])([\w-]+)(?:\s+header)?(?:(?:\\*["'])?\s*(?:\]\s*)?[:=]|\s+is\s+\S)/gi;
const booleanSourceAssignment = /(?<=\bbool[ \t]+)[A-Za-z_]\w*[ \t]*=[ \t]*(?:true|false)[ \t]*;/g;
const jestFunctionSourceAssignment = /(?<![\w-])[A-Za-z_]\w*Authorization\w*[ \t]*:[ \t]*jest\.fn\([ \t]*\)(?=[ \t\r\n]*[,}])/g;
const authorizationHeaderSetter = /\.\s*(?:set|append|setRequestHeader)\s*\(\s*\\*["']authorization\\*["']\s*,/i;
const basicCredential = /\bbasic\s+([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])/gi;
const credentialQuestion = /\b(?:password|passphrase|passwd|passcode|credential|authorization(?:\s+header)?|verification\s+code|one[ -]time\s+(?:code|password)|(?:MFA|2FA|security|recovery|backup)\s+code|OTP|TOTP|PIN|(?:access|refresh|id|session|authentication)\s*[_-]?\s*token|API\s*[_-]?\s*key|private\s*[_-]?\s*key|client\s*[_-]?\s*secret|cookie|secret)s?\b/i;
const credentialSolicitation = /\b(?:enter|paste|provide|send|share|supply|submit|type|input|give|tell|what\s+(?:is|are)|required|needed)\b/i;
const credentialTest = new RegExp(`${credentialQuestion.source}(?:[-\\s]+(?:reset|validation|rotation|expiration))?[-\\s]+(?:tests?|specs?)\\b`, "gi");
const credentialValue = new RegExp(`${credentialQuestion.source}(?:\\s*[:=]|\\s+(?:is|are)\\s+\\S)`, "i");
const credentialPath = /(?:^|[\\/])(?:\.auth|\.edge-profile|\.ssh|\.aws|\.azure|\.env(?:\.[^\\/]*)?|credentials(?:\.[^\\/]*)?)(?:[\\/]|$)/i;
const permissionBlockReasons = {
  unsupported: "The runtime supplied an unsupported or incomplete request.",
  oversized: "The complete review exceeds the 8192-character display limit. Use Review source-edit access when offered, or an existing reviewed runner/helper; do not split or repackage this operation.",
  "sensitive-path": "The destination may contain credentials or browser state. Complete sign-in in the normal browser; do not grant access to private state as a workaround.",
  "sensitive-content": "The details contain credential-like values or assignments. Use an existing reviewed authentication helper; never paste credentials or resend the hidden content.",
  "control-characters": "The details contain unsupported control characters. Use an existing reviewed runner/helper; do not encode or repackage this operation."
};

export const NATIVE_RUNTIME_REVIEW_GUIDANCE =
  "Native runtime review is available through the live permission and user-question bridges for this executor. " +
  "Dashboard canReviewPermissions is only a pending legacy folder-review indicator; false or an empty request list " +
  "does not mean these bridges are unavailable. Await outstanding tools and re-read the same instance/job/request " +
  "before treating a permission snapshot as a blocker. Respect every earlier denial: never retry, reconstruct, " +
  "split or repackage its operation, recover hidden details, or infer approval from existing file trust. " +
  "Continue independent authorized work. If a materially different safe proposal needs an owner decision, " +
  "present its purpose, exact scope and remaining restrictions through the live user-question tool before ending " +
  "the stage merely because no review is pending. This is a non-executing proposal, not a permission grant. " +
  "A question answer never supplies a native permission decision, and Allow all never answers a question. " +
  "Neither supersedes an earlier denial or bypasses managed policy, sign-in or business-write controls. " +
  "Use the existing identity-bound source-edit " +
  "review flow when offered; do not invent a replacement approval. If no safe proposal exists or the owner " +
  "declines it, report the exact blocker without repeating the request.";

const SAFE_RECOVERY_GUIDANCE =
  "Do not replay, encode, conceal, split or repackage the rejected operation to evade review. " +
  "Reuse existing reviewed repository-owned tests, configured runner commands and authentication helpers. " +
  "Do not create or modify credential-handling code as a workaround. Keep completed evidence and existing failures. " +
  "Human sign-in, managed policy and normal permissions remain required. This grants no new file access, " +
  "external writes or publication. If a safe prerequisite is unavailable, explain the exact blocker. " +
  NATIVE_RUNTIME_REVIEW_GUIDANCE;

export const PERMISSION_RECOVERY_GUIDANCE =
  "The user denied this exact operation and requested safe recovery of the blocked stage. " +
  SAFE_RECOVERY_GUIDANCE;

export const AUTOMATIC_PERMISSION_RECOVERY_GUIDANCE =
  "FixLab rejected an unreviewable operation and requested one safe recovery for this executor. " +
  SAFE_RECOVERY_GUIDANCE;

function* quotedTextTokens(value, quote = '"', decode = false) {
  const token = quote === '"' ? /"(?:\\.|[^"\\])*"/uy : /'(?:\\.|[^'\\])*'/uy;
  let scanned = 0;
  let cursor = 0;
  while ((cursor = value.indexOf(quote, cursor)) >= 0) {
    token.lastIndex = cursor;
    const text = token.exec(value)?.[0];
    scanned += text?.length ?? value.length - cursor;
    if (scanned > 16 * value.length) { yield { limit: true }; return; }
    if (!text) { cursor++; continue; }
    let decoded;
    if (decode) {
      try {
        decoded = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) { throw error; }
        cursor++;
        continue;
      }
    }
    const end = cursor + text.length;
    yield { index: cursor, end, text, decoded };
    // The closing quote may also open a real key after an ambiguous prose/diff quote.
    cursor = end - 1;
  }
}

export function* validJsonStringTokens(value) {
  yield* quotedTextTokens(value, '"', true);
}

function quotedUrlBoundary(value, candidate) {
  let left = candidate.index - 1;
  while (left >= 0 && /[ \t]/u.test(value[left])) { left--; }
  const framed = left < 0 || /[\r\n[({=:,]/u.test(value[left]);
  let right = candidate.end;
  while (right < value.length && /\s/u.test(value[right])) { right++; }
  if (right === value.length) { return true; }
  if (value[right] === ">") { return value[left] === "="; }
  return (framed || shellArgumentQuote(value, candidate)) &&
    (right > candidate.end || /[,;)\]}:=@]/u.test(value[right]));
}

function shellArgumentQuote(value, scope) {
  let left = scope.index - 1;
  while (left >= 0 && /[ \t]/u.test(value[left])) { left--; }
  let start = left;
  while (start > 0 && /[\w-]/u.test(value[start - 1])) { start--; }
  return (value[left] === "=" &&
    /^--?[A-Za-z][\w-]*$/u.test(value.slice(start, left)) &&
    (start === 0 || /\s/u.test(value[start - 1]))) ||
    (scope.index > 0 && /[ \t]/u.test(value[scope.index - 1]) &&
      left >= 0 && !/[\r\n[({=:,]/u.test(value[left]));
}

function quotedAuthorityContinuation(value, scope, limit) {
  const shellArgument = shellArgumentQuote(value, scope);
  let quote = "";
  let escaped = false;
  let scanned = 0;
  let end = null;
  for (let index = scope.end; index < value.length; index++) {
    if (++scanned > limit) { return { limit: true }; }
    const character = value[index];
    if (/[\t\r\n]/u.test(character)) { continue; }
    if (/[\\/]/u.test(character) || (!quote && /\s/u.test(character)) ||
        (!quote && (/[<>;]/u.test(character) ||
          (!shellArgument && /[,()[\]{}]/u.test(character))))) { break; }
    if (character === "@" && (!quote || shellArgument)) {
      end = index + 1;
    }
    if (escaped) { escaped = false; continue; }
    if (character === "\\") { escaped = true; continue; }
    if (quote) {
      if (character === quote) { quote = ""; }
    } else if (character === '"' || character === "'") {
      quote = character;
    }
  }
  return { end, scanned };
}

function shellEscapedUrlSpans(value) {
  if (!value.includes("\\")) { return []; }
  const spans = [];
  let characters = [];
  let offsets = [];
  let quote = "";
  let escaped = false;
  const finishArgument = () => {
    if (!escaped) { return true; }
    const argument = characters.join("");
    const prefix = argument.match(/^[^=\s"'()[\]{},;<>|&]+=/u)?.[0].length ?? 0;
    const url = argument.slice(prefix);
    if (!/^h[\t\r\n]*t[\t\r\n]*t[\t\r\n]*p(?:[\t\r\n]*s)?[\t\r\n]*:/iu.test(url)) { return true; }
    const candidates = credentialUrlSpans(url, false);
    if (candidates === null) { return false; }
    for (const candidate of candidates) {
      spans.push({ start: offsets[prefix + candidate.start], end: offsets[prefix + candidate.end - 1] + 1 });
    }
    return true;
  };
  for (let index = 0; index <= value.length; index++) {
    const character = value[index];
    if (index === value.length || (!quote && /[\s|&;()<>]/u.test(character))) {
      if (!finishArgument()) { return null; }
      characters = [];
      offsets = [];
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      const next = value[index + 1];
      if (next === "\n" || (next === "\r" && value[index + 2] === "\n")) {
        escaped = true;
        index += next === "\r" ? 2 : 1;
        continue;
      }
      if (next !== undefined && (!quote || /[$`"\\]/u.test(next))) {
        escaped = true;
        characters.push(next);
        offsets.push(++index);
        continue;
      }
    }
    if (character === quote) { quote = ""; continue; }
    if (!quote && (character === '"' || character === "'")) { quote = character; continue; }
    characters.push(character);
    offsets.push(index);
  }
  return spans;
}

export function credentialUrlSpans(value, decodeShellEscapes = true) {
  const escapedSpans = decodeShellEscapes ? shellEscapedUrlSpans(value) : [];
  if (escapedSpans === null) { return null; }
  if (!/h[\t\r\n]*t[\t\r\n]*t[\t\r\n]*p(?:[\t\r\n]*s)?[\t\r\n]*:/iu.test(value)) {
    return escapedSpans;
  }
  const offsets = [];
  const characters = [];
  for (let index = 0; index < value.length; index++) {
    if (/[\t\r\n]/u.test(value[index])) { continue; }
    offsets.push(index);
    characters.push(value[index] === "\\" ? "/" : value[index]);
  }
  const normalized = characters.join("");
  const scopes = [];
  for (const quote of ['"', "'"]) {
    for (const candidate of quotedTextTokens(value, quote)) {
      if (candidate.limit) { return null; }
      if (!quotedUrlBoundary(value, candidate)) { continue; }
      let serialized = false;
      if (quote === '"') {
        try { JSON.parse(candidate.text); serialized = true; }
        catch (error) { if (!(error instanceof SyntaxError)) { throw error; } }
      }
      scopes.push({ ...candidate, serialized });
    }
  }
  scopes.sort((a, b) => a.index - b.index);
  const spans = escapedSpans;
  const active = [];
  const continuations = new Map();
  let continuationBudget = 16 * value.length;
  let cursor = 0;
  for (const scheme of normalized.matchAll(/https?:\/*/giu)) {
    const start = offsets[scheme.index];
    while (cursor < scopes.length && scopes[cursor].index < start) {
      active.push(scopes[cursor++]);
    }
    while (active.length && active.at(-1).end <= start) { active.pop(); }
    const scope = active.at(-1);
    let end = offsets.length;
    let continuation = null;
    if (scope) {
      if (!continuations.has(scope)) {
        const continuation = quotedAuthorityContinuation(value, scope, continuationBudget);
        if (continuation.limit) { return null; }
        continuationBudget -= continuation.scanned;
        continuations.set(scope, continuation.end);
      }
      continuation = continuations.get(scope);
      // Only standalone serialized strings can be checked independently by the JSON decoder.
      if (scope.serialized && continuation === null) { continue; }
      const boundary = continuation ?? scope.end - 1;
      let lower = scheme.index;
      let upper = end;
      while (lower < upper) {
        const middle = Math.floor((lower + upper) / 2);
        if (offsets[middle] < boundary) { lower = middle + 1; }
        else { upper = middle; }
      }
      end = lower;
    }
    const candidate = normalized.slice(scheme.index, end);
    if (continuation !== null && !/[/?#]/u.test(candidate.slice(scheme[0].length))) {
      spans.push({ start, end: continuation });
      continue;
    }
    let length = candidate.match(/^https?:\/*[^/?#\s]+@/iu)?.[0].length;
    if (!length) {
      const unquotedArgument = !scope && /(?:^|\s)--?[\w-]+=$/u.test(value.slice(0, start));
      const bounded = unquotedArgument ? candidate.split(/\s+(?=--?[A-Za-z])/u, 1)[0] : candidate;
      const authority = bounded.match(/^https?:\/*([^/?#]*)/iu)?.[1] ?? "";
      const separator = authority.lastIndexOf("@");
      const userinfo = authority.slice(0, separator);
      const host = authority.slice(separator + 1).match(/^\S+/u)?.[0];
      const spaced = separator >= 0 && host
        ? `${scheme[0]}${userinfo}@${host}` : null;
      if (spaced) {
        try {
          const parsed = new URL(spaced);
          if (parsed.username || parsed.password) { length = spaced.lastIndexOf("@") + 1; }
        } catch (error) {
          if (!(error instanceof TypeError)) { throw error; }
          return null;
        }
      }
    }
    if (length) { spans.push({ start, end: offsets[scheme.index + length - 1] + 1 }); }
  }
  const merged = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) { previous.end = Math.max(previous.end, span.end); }
    else { merged.push(span); }
  }
  return merged;
}

export function hasCredentialUrl(value) {
  const spans = credentialUrlSpans(value);
  return spans === null || spans.length > 0;
}

function precedingHeaderSetter(value, index) {
  index--;
  const skipWhitespace = () => {
    while (index >= 0 && /\s/u.test(value[index])) { index--; }
  };
  skipWhitespace();
  if (value[index--] !== "(") { return ""; }
  skipWhitespace();
  const end = index + 1;
  let characters = 0;
  while (index >= 0 && /[a-z]/iu.test(value[index])) {
    if (++characters > 16) { return ""; }
    index--;
  }
  const method = value.slice(index + 1, end);
  if (!/^(?:set|append|setRequestHeader)$/iu.test(method)) { return ""; }
  skipWhitespace();
  return value[index] === "." ? `.${method}(` : "";
}

export function hasUnsafeSerializedText(value, isUnsafe, depth = 0, isUnsafeRaw) {
  value = value.replace(/^[+-](?![+-])/gmu, "");
  if (isUnsafeRaw?.(value)) { return true; }
  const separator = /\s*(?:\]\s*)?[:=]/uy;
  const comma = /\s*,/uy;
  const canonical = [];
  let copiedThrough = 0;
  for (const candidate of validJsonStringTokens(value)) {
    if (candidate.limit) { return true; }
    const { index: cursor, end, decoded } = candidate;
    if (depth >= 16 || hasUnsafeSerializedText(decoded, isUnsafe, depth + 1, isUnsafeRaw)) { return true; }
    separator.lastIndex = end;
    const suffix = separator.exec(value)?.[0];
    if (suffix && isUnsafe(`${JSON.stringify(decoded)}${suffix}`)) { return true; }
    comma.lastIndex = end;
    const setter = precedingHeaderSetter(value, cursor);
    if (setter && comma.exec(value) && isUnsafe(`${setter}${JSON.stringify(decoded)},`)) { return true; }
    if (cursor >= copiedThrough) {
      canonical.push(value.slice(copiedThrough, cursor), `"${decoded}"`);
      copiedThrough = end;
    }
  }
  canonical.push(value.slice(copiedThrough));
  return isUnsafe(canonical.join(""));
}

function hasCredentialLikeText(value) {
  return hasUnsafeSerializedText(value, hasPlainCredentialLikeText, 0, hasCredentialUrl);
}

function hasPlainCredentialLikeText(value) {
  if (secret.test(value) || authorizationHeaderSetter.test(value)) { return true; }
  let sourceAssignments;
  for (const assignment of value.matchAll(credentialAssignment)) {
    if (/authorization/i.test(assignment[1])) {
      sourceAssignments ??= new Set(
        [...value.matchAll(booleanSourceAssignment), ...value.matchAll(jestFunctionSourceAssignment)]
          .map((declaration) => declaration.index)
      );
      if (!sourceAssignments.has(assignment.index)) { return true; }
    }
  }
  for (const [, encoded] of value.matchAll(basicCredential)) {
    // Basic credentials encode user:password, unlike ordinary authentication prose.
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.includes(0x3a) &&
        decoded.toString("base64").replace(/=+$/u, "") === encoded.replace(/=+$/u, "")) {
      return true;
    }
  }
  return false;
}

export function safeRuntimeText(value, limit = 8192) {
  return typeof value === "string" && value.length <= limit &&
    !hasCredentialLikeText(value) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}

function requestsCredentials(value) {
  return credentialQuestion.test(value) &&
    (credentialSolicitation.test(value) || credentialQuestion.test(value.replace(credentialTest, "")));
}

export function validateSourceEditReview(value) {
  if (!value || typeof value.fileName !== "string" || !safeRuntimeText(value.fileName, 400) ||
      /^[\\/]|[*?:]/.test(value.fileName) ||
      value.fileName.split(/[\\/]/).some((part) => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(value.reviewCharacters) || value.reviewCharacters <= 8192 ||
      value.reviewCharacters > MAX_RUNTIME_FRAME_BYTES) {
    throw new Error("Invalid oversized source-edit review metadata.");
  }
  return { fileName: value.fileName, reviewCharacters: value.reviewCharacters };
}

export function recordedSourceEditReview(value) {
  if (value === undefined || value === null) { return null; }
  if (typeof value.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(value.requestId)) {
    throw new Error("Invalid recorded source-edit request identity.");
  }
  return { requestId: value.requestId, ...validateSourceEditReview(value) };
}

export function sourceEditAuthorization(value) {
  const { fileName } = validateSourceEditReview(value);
  return `I explicitly authorize a fresh attempt at the previously reviewed source edit in ${fileName}. ` +
    "This supersedes the earlier denial only for that edit under the reviewed source/test file trust for this job and checkout. " +
    "Do not reopen the old approval, split or conceal the edit, retry other denied operations, or bypass full content, path, managed-policy or sandbox checks.";
}

export function validateRuntimeUsage(value, previous = {}) {
  const usage = {};
  for (const name of ["inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens"]) {
    if (!Number.isSafeInteger(value?.[name]) || value[name] < (previous[name] ?? 0)) {
      throw new Error("Copilot sent invalid or decreasing structured usage counters.");
    }
    usage[name] = value[name];
  }
  if (usage.cachedInputTokens > usage.inputTokens) {
    throw new Error("Copilot cached input cannot exceed total structured input.");
  }
  usage.cacheReusePercent = usage.inputTokens > 0
    ? usage.cachedInputTokens / usage.inputTokens * 100 : 0;
  return usage;
}

export function runtimePermissionPrompt(request) {
  const text = (value) => typeof value === "string" && value.trim().length > 0;
  const supported = {
    shell: text(request?.fullCommandText),
    read: text(request?.path),
    write: text(request?.fileName) && typeof request?.diff === "string",
    url: text(request?.url),
    mcp: text(request?.serverName) && text(request?.toolName)
  }[request?.kind] === true;
  const fields = {
    kind: request?.kind,
    intention: request?.intention,
    command: request?.fullCommandText,
    path: request?.path ?? request?.fileName,
    diff: request?.diff,
    url: request?.url,
    server: request?.serverName,
    tool: request?.toolName,
    readOnly: request?.readOnly,
    arguments: request?.args,
    possiblePaths: request?.possiblePaths,
    possibleUrls: request?.possibleUrls,
    warning: request?.warning,
    sandboxBypass: request?.requestSandboxBypass === true,
    sandboxPermissiveRetry: request?.requestSandboxPermissive === true,
    sandboxReason: request?.requestSandboxBypassReason,
    managedHumanApprovalRequired: request?.managedApprovalRequired === true
  };
  let hasControlCharacters = false;
  const details = JSON.stringify(fields, (_key, value) => {
    if (typeof value === "string" && /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
      hasControlCharacters = true;
    }
    return value;
  }, 2);
  const sensitivePath = ["read", "write"].includes(request?.kind) &&
    credentialPath.test(request.path ?? request.fileName ?? "");
  const reviewable = supported && !sensitivePath && !hasControlCharacters && safeRuntimeText(details);
  const blockedReasons = [
    ...(!supported ? ["unsupported"] : []),
    ...(details.length > 8192 ? ["oversized"] : []),
    ...(sensitivePath ? ["sensitive-path"] : []),
    ...(hasCredentialLikeText(details) ? ["sensitive-content"] : []),
    ...(hasControlCharacters ? ["control-characters"] : [])
  ];
  const canRecover = !reviewable && supported && !sensitivePath &&
    !request.managedApprovalRequired && !request.requestSandboxBypass &&
    !request.requestSandboxPermissive && !request.sandboxPathGrant && !request.warning;
  const canUseFileTrust = request?.kind === "write" && supported && !sensitivePath && !hasControlCharacters &&
    Buffer.byteLength(details, "utf8") <= MAX_RUNTIME_FRAME_BYTES &&
    safeRuntimeText(request.diff, MAX_RUNTIME_FRAME_BYTES) &&
    safeRuntimeText(details, MAX_RUNTIME_FRAME_BYTES);
  return {
    kind: "permission",
    title: "Copilot requests permission",
    details: reviewable ? details :
      `Approval is unavailable. Original details are hidden.\n${blockedReasons.map((reason) => permissionBlockReasons[reason]).join("\n")}\n` +
      (canRecover
        ? "Deny and request safe recovery to reuse existing reviewed tests and helpers in this same job. The rejected operation will not be approved or replayed."
        : "Deny this operation. Complete human sign-in or resolve the underlying policy/prerequisite before retrying; no restriction can be overridden here."),
    canApprove: reviewable,
    canUseFileTrust,
    reviewCharacters: details.length,
    ...(blockedReasons.length ? { blockedReasons } : {}),
    ...(canRecover ? { canRecover: true } : {}),
    choices: [],
    allowFreeform: false
  };
}

export function runtimeQuestionPrompt(request) {
  const choices = request?.choices ?? [];
  if (!safeRuntimeText(request?.question, 4000) ||
      requestsCredentials(request.question) ||
      !Array.isArray(choices) || choices.length > 20 ||
      choices.some((choice) => !safeRuntimeText(choice, 1000) || requestsCredentials(choice))) {
    throw new Error("Copilot requested sensitive, unsupported or oversized input. Complete authentication in the normal browser; never enter credentials in FixLab.");
  }
  if (choices.length === 0 && request.allowFreeform === false) {
    throw new Error("Copilot supplied a question without an available answer.");
  }
  return {
    kind: "question",
    title: "Copilot needs your input",
    details: request.question,
    choices,
    allowFreeform: request.allowFreeform !== false,
    canApprove: false
  };
}

export function runtimeConversationQuestion(request) {
  const canAnswer = request.kind === "question" &&
    [request.title, request.details, ...request.choices].every((value) =>
      safeRuntimeText(value, 4000) && !requestsCredentials(value) && !/https?:\/\//i.test(value));
  if (canAnswer) {
    return {
      kind: "runtime-question",
      requestId: request.id,
      message: request.details,
      choices: [...request.choices],
      allowFreeform: request.allowFreeform,
      responseChannel: "conversation",
      actions: ["answer"]
    };
  }
  const reasons = (request.blockedReasons ?? []).map((reason) => permissionBlockReasons[reason]).filter(Boolean);
  return {
    kind: "runtime-input",
    requestId: request.id,
    message: request.kind === "question"
      ? "Copilot is waiting for input containing details reserved for the dashboard. Review and answer the exact question in its browser panel; no answer or approval is inferred."
      : `Copilot is waiting for a native permission decision in the dashboard's browser panel. ${reasons.join(" ")} ${
        request.automaticRecoveryAttempted === true
          ? "Automatic safe recovery was already attempted once. Resolve the remaining prerequisite using the guidance above; further recovery requires an explicit dashboard decision."
        : request.canRecover === true
          ? "Deny and request safe recovery is available there; it denies this operation without granting access or replaying it."
          : "Review the exact request there; connected conversation replies cannot grant runtime permissions."
      }`,
    ...(reasons.length ? { blockedReasons: [...request.blockedReasons] } : {}),
    ...(request.automaticRecoveryAttempted === true ? { automaticRecoveryAttempted: true } : {}),
    canRecover: request.canRecover === true,
    responseChannel: "dashboard",
    actions: []
  };
}

export function createRuntimeRequestBridge({ send, onChange }) {
  const pending = new Map();
  const publish = () => onChange([...pending.values()]);
  return {
    receive(value) {
      if (pending.size >= MAX_RUNTIME_REQUESTS ||
          typeof value?.id !== "string" ||
          !/^[a-f0-9-]{36}$/.test(value.id) || pending.has(value.id) ||
          !["permission", "question"].includes(value.kind) ||
          !safeRuntimeText(value.title, 200) || !safeRuntimeText(value.details) ||
          !Array.isArray(value.choices) || value.choices.length > 20 ||
          value.choices.some((choice) => !safeRuntimeText(choice, 1000)) ||
          (value.kind === "question" &&
            [value.title, value.details, ...value.choices].some((text) => requestsCredentials(text))) ||
          typeof value.canApprove !== "boolean" ||
          typeof value.allowFreeform !== "boolean" ||
          (value.perAction !== undefined &&
            (value.perAction !== true || value.kind !== "permission" || !value.canApprove ||
              value.canAllowAll === true || value.grantScope !== undefined)) ||
          (value.blockedReasons !== undefined &&
            (value.kind !== "permission" || value.canApprove ||
              !Array.isArray(value.blockedReasons) || !value.blockedReasons.length ||
              value.blockedReasons.length > Object.keys(permissionBlockReasons).length ||
              new Set(value.blockedReasons).size !== value.blockedReasons.length ||
              value.blockedReasons.some((reason) => !Object.hasOwn(permissionBlockReasons, reason)))) ||
          (value.canRecover !== undefined &&
            (value.canRecover !== true || value.kind !== "permission" ||
              value.canApprove || !value.blockedReasons?.length)) ||
          (value.automaticRecoveryAttempted !== undefined &&
            (value.automaticRecoveryAttempted !== true || value.kind !== "permission" ||
              value.canApprove || value.canRecover !== true)) ||
          (value.sourceEditReview !== undefined &&
            (!value.sourceEditReview || value.kind !== "permission" || value.canApprove || value.canRecover !== true ||
              value.blockedReasons?.length !== 1 || value.blockedReasons[0] !== "oversized" ||
              Object.keys(value.sourceEditReview ?? {}).some((key) =>
                !["fileName", "reviewCharacters"].includes(key)))) ||
          (value.canAllowAll !== undefined &&
            (typeof value.canAllowAll !== "boolean" ||
              (value.canAllowAll && (value.kind !== "permission" || !value.canApprove)))) ||
          (value.grantScope !== undefined &&
            (!value.canApprove || value.kind !== "permission" ||
              !["repository-reads", "exact-test-command", "publication-batch"].includes(value.grantScope)))) {
        throw new Error("Copilot sent an invalid or excessive runtime request.");
      }
      pending.set(value.id, {
        id: value.id,
        kind: value.kind,
        title: value.title,
        details: value.details,
        choices: [...value.choices],
        canApprove: value.canApprove,
        allowFreeform: value.allowFreeform,
        ...(value.perAction === true ? { perAction: true } : {}),
        ...(value.blockedReasons ? { blockedReasons: [...value.blockedReasons] } : {}),
        ...(value.canRecover === true ? { canRecover: true } : {}),
        ...(value.automaticRecoveryAttempted === true ? { automaticRecoveryAttempted: true } : {}),
        ...(value.sourceEditReview ? { sourceEditReview: validateSourceEditReview(value.sourceEditReview) } : {}),
        ...(value.canAllowAll === true ? { canAllowAll: true } : {}),
        ...(value.grantScope ? { grantScope: value.grantScope } : {})
      });
      publish();
    },
    respond(id, response) {
      const request = pending.get(id);
      if (!request) {
        throw new Error("The runtime request is stale or was already answered.");
      }
      const { action, choice, answer } = response;
      let result = { type: "response", id, action };
      if (response.recover !== undefined) {
        if (response.recover !== true || action !== "deny" || request.canRecover !== true) {
          throw new Error("Guided recovery is not available for this request.");
        }
        result.recover = true;
      }
      if (response.scope !== undefined) {
        if (action !== "allow" || (response.scope === "all-tools"
          ? request.canAllowAll !== true
          : !request.grantScope || response.scope !== request.grantScope)) {
          throw new Error("This job-scoped permission decision is not available.");
        }
        result.scope = response.scope;
      }
      if (request.kind === "permission") {
        if (!["allow", "deny"].includes(action) ||
            (action === "allow" && !request.canApprove)) {
          throw new Error("This permission decision is not available.");
        }
      } else if (action === "answer") {
        if (Number.isInteger(choice) && choice >= 0 &&
            choice < request.choices.length) {
          result = { ...result, answer: request.choices[choice], wasFreeform: false };
        } else if (choice === undefined && request.allowFreeform &&
            safeRuntimeText(answer, 4000) && answer.trim() &&
            !credentialValue.test(answer) && !requestsCredentials(answer)) {
          result = { ...result, answer, wasFreeform: true };
        } else {
          throw new Error("Select an available choice or supply a non-sensitive answer.");
        }
      } else if (action !== "cancel") {
        throw new Error("This question decision is not available.");
      }
      send(result);
      pending.delete(id);
      publish();
    },
    cancel(notify = true) {
      if (notify) {
        for (const id of pending.keys()) {
          send({ type: "response", id, action: "cancel" });
        }
      }
      pending.clear();
      publish();
    }
  };
}

export function runtimeRequestId() {
  return randomUUID();
}
