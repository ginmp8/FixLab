import { configuredValidationEnvironments } from "./validation-environments.js";

function normalizedStatePath(path) {
  return path.replaceAll("\\", "/").split("/").filter(part => part && part !== ".").join("/").toLowerCase();
}

function overlaps(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function configuredBrowserTargets(profile) {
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
  const statePaths = localStatePaths.map(normalizedStatePath);
  for (const [id, target] of Object.entries(targets)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(id) || id === "local" ||
        !target || typeof target !== "object" || Array.isArray(target) ||
        Object.keys(target).some(key => !["environment", "url", "statusPaths"].includes(key)) ||
        !environments.includes(target.environment) ||
        !/^(?:dev|development|test|sit|uat|ppe)$/iu.test(target.environment)) {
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
          !normalizedStatePath(path) || /[\u0000-\u001f]|^[\\/]|:|(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path))) {
      throw new Error("Hosted browser targets require repository-contained authentication status paths.");
    }
    for (const path of target.statusPaths.map(normalizedStatePath)) {
      if (statePaths.some(existing => overlaps(path, existing))) {
        throw new Error("Hosted authentication status paths must be separate from local and other target state.");
      }
      statePaths.push(path);
    }
  }
  return targets;
}

export function selectedBrowserTarget(profile, id = "", environment, mode) {
  const targets = configuredBrowserTargets(profile);
  if (id === "" || id === "local" || id === undefined) { return null; }
  if (typeof id !== "string" || !Object.hasOwn(targets, id)) {
    throw new Error("Select a profile-approved browserTarget, not an arbitrary URL.");
  }
  const target = targets[id];
  if (mode !== "playwright-only" || environment !== target.environment) {
    throw new Error("Hosted browser targets require a browser-only job in their explicitly selected environment.");
  }
  return { id, ...target, url: new URL(target.url).origin };
}
