import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { configuredValidationEnvironments, validateTargetEnvironment } from "./validation-environments.js";

export function canonicalBrowserStatePath(path, workingDirectory) {
  const absolute = resolve(workingDirectory, path.replaceAll("\\", sep).replaceAll("/", sep));
  let parent = absolute;
  const suffix = [];
  for (;;) {
    try {
      const canonical = resolve(realpathSync(parent), ...suffix).replaceAll("\\", "/");
      return process.platform === "win32" ? canonical.toLowerCase() : canonical;
    } catch (error) {
      if (error.code !== "ENOENT") { throw error; }
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Authentication state has an unresolvable symbolic link.");
      }
      const next = dirname(parent);
      if (next === parent) { throw error; }
      suffix.unshift(parent.slice(next.length).replace(/^[\\/]/u, ""));
      parent = next;
    }
  }
}

export function browserAuthenticationProtectedPaths(profile, repository) {
  const browser = profile.browserAutomation ?? {};
  const local = browser.authentication?.statusPaths ?? [];
  if (!Array.isArray(local) || local.some(path => typeof path !== "string")) {
    throw new Error("Authentication status paths must be an array of strings.");
  }
  const workingDirectory = resolve(repository, browser.workingDirectory ??
    profile.applications?.frontend?.workingDirectory ?? ".");
  return [
    ...local,
    ...Object.values(configuredBrowserTargets(profile, repository)).flatMap(target => target.statusPaths)
  ].map(path => canonicalBrowserStatePath(path, workingDirectory));
}

function overlaps(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function configuredBrowserTargets(profile, repository = process.cwd()) {
  const targets = profile.browserAutomation?.targets;
  if (targets === undefined) { return {}; }
  if (!targets || typeof targets !== "object" || Array.isArray(targets) ||
      Object.keys(targets).length > 8 || profile.browserAutomation.mode === "api" ||
      profile.browserAutomation.dataSafety?.productionAllowed !== false) {
    throw new Error("Hosted browser targets require at most eight explicitly non-production UI targets.");
  }
  const environments = configuredValidationEnvironments(profile);
  const localStatePaths = profile.browserAutomation.authentication?.statusPaths ?? [];
  if (!Array.isArray(localStatePaths) || localStatePaths.some(path => typeof path !== "string")) {
    throw new Error("Local authentication status paths must be an array of strings before configuring hosted targets.");
  }
  const workingDirectory = resolve(repository, profile.browserAutomation.workingDirectory ??
    profile.applications?.frontend?.workingDirectory ?? ".");
  const canonicalWorkingDirectory = canonicalBrowserStatePath(".", workingDirectory);
  const stateRoot = canonicalWorkingDirectory.endsWith("/")
    ? canonicalWorkingDirectory : `${canonicalWorkingDirectory}/`;
  const statePaths = localStatePaths.map(path => canonicalBrowserStatePath(path, workingDirectory));
  const normalizedTargets = {};
  for (const [id, target] of Object.entries(targets)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(id) || id === "local" ||
        !target || typeof target !== "object" || Array.isArray(target) ||
        Object.keys(target).some(key => !["environment", "url", "statusPaths"].includes(key)) ||
        typeof target.environment !== "string" ||
        !environments.some(environment => environment.toLowerCase() === target.environment.trim().toLowerCase()) ||
        /^(?:prod|prd|production|live|local)$/iu.test(target.environment.trim())) {
      throw new Error("Each hosted browser target requires a named, profile-approved non-production environment.");
    }
    if (typeof target.url !== "string" || target.url.length > 2000) {
      throw new Error("Hosted browser targets require exact credential-free HTTPS origins.");
    }
    const url = new URL(target.url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== "/" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      throw new Error("Hosted browser targets require exact credential-free HTTPS origins.");
    }
    if (!Array.isArray(target.statusPaths) || !target.statusPaths.length ||
        target.statusPaths.length > 8 || target.statusPaths.some(path =>
          typeof path !== "string" || !path || path.length > 500 || path !== path.trim() ||
          !path.replaceAll("\\", "/").split("/").some(part => part && part !== ".") ||
          /[\u0000-\u001f]|^[\\/]|:|(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path))) {
      throw new Error("Hosted browser targets require repository-contained authentication status paths.");
    }
    for (const path of target.statusPaths.map(path => canonicalBrowserStatePath(path, workingDirectory))) {
      if (path === canonicalWorkingDirectory || !path.startsWith(stateRoot)) {
        throw new Error("Hosted authentication status paths must remain contained within their working directory.");
      }
      if (statePaths.some(existing => overlaps(path, existing))) {
        throw new Error("Hosted authentication status paths must be separate from local and other target state.");
      }
      statePaths.push(path);
    }
    normalizedTargets[id] = { ...target, environment: validateTargetEnvironment(target.environment, environments) };
  }
  return normalizedTargets;
}

export function selectedBrowserTarget(profile, id = "", environment, mode, repository = process.cwd()) {
  const targets = configuredBrowserTargets(profile, repository);
  if (id === "" || id === "local" || id === undefined) { return null; }
  if (typeof id !== "string" || !Object.hasOwn(targets, id)) {
    throw new Error("Select a profile-approved browserTarget, not an arbitrary URL.");
  }
  const target = targets[id];
  if (mode !== "playwright-only" ||
      validateTargetEnvironment(environment, configuredValidationEnvironments(profile)) !== target.environment) {
    throw new Error("Hosted browser targets require a browser-only job in their explicitly selected environment.");
  }
  return { id, ...target, url: new URL(target.url).origin };
}
