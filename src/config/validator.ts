/**
 * JSON Schema-style validation for harness.json.
 * Keeps dependencies minimal by implementing validation directly.
 */

// Types are validated dynamically, not via imports

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
}

export function validateConfig(data: unknown): ValidationResult {
  const errors: ValidationError[] = [];

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { valid: false, errors: [{ path: "", message: "Config must be an object" }] };
  }

  const config = data as Record<string, unknown>;

  if ("components" in config) {
    validateComponents(config["components"], errors);
  }

  if ("protectedPaths" in config) {
    validateStringArray(config["protectedPaths"], "protectedPaths", errors);
  }

  if ("planDir" in config && typeof config["planDir"] !== "string") {
    errors.push({ path: "planDir", message: "must be a string" });
  }

  if ("approval" in config) {
    validateApproval(config["approval"], errors);
  }

  if ("checks" in config) {
    validateChecks(config["checks"], errors);
  }

  if ("runLog" in config) {
    validateRunLog(config["runLog"], errors);
  }

  const allowedKeys = new Set([
    "$schema",
    "components",
    "protectedPaths",
    "planDir",
    "approval",
    "checks",
    "runLog",
  ]);
  for (const key of Object.keys(config)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: key, message: `unknown property "${key}"` });
    }
  }

  return { valid: errors.length === 0, errors };
}

function validateComponents(value: unknown, errors: ValidationError[]): void {
  if (!Array.isArray(value)) {
    errors.push({ path: "components", message: "must be an array" });
    return;
  }

  const names = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const component = value[i];
    const path = `components[${i}]`;

    if (typeof component !== "object" || component === null || Array.isArray(component)) {
      errors.push({ path, message: "must be an object" });
      continue;
    }

    const c = component as Record<string, unknown>;

    if (typeof c["name"] !== "string" || c["name"].length === 0) {
      errors.push({ path: `${path}.name`, message: "must be a non-empty string" });
    } else if (names.has(c["name"])) {
      errors.push({ path: `${path}.name`, message: `duplicate component name "${c["name"]}"` });
    } else {
      names.add(c["name"]);
    }

    if (!Array.isArray(c["paths"]) || c["paths"].length === 0) {
      errors.push({ path: `${path}.paths`, message: "must be a non-empty array of strings" });
    } else {
      for (let j = 0; j < c["paths"].length; j++) {
        if (typeof c["paths"][j] !== "string") {
          errors.push({ path: `${path}.paths[${j}]`, message: "must be a string" });
        }
      }
    }

    if ("test" in c) {
      validateCheckCommand(c["test"], `${path}.test`, errors);
    }
    if ("lint" in c) {
      validateCheckCommand(c["lint"], `${path}.lint`, errors);
    }
    if ("typecheck" in c) {
      validateCheckCommand(c["typecheck"], `${path}.typecheck`, errors);
    }

    const allowedComponentKeys = new Set(["name", "paths", "test", "lint", "typecheck"]);
    for (const key of Object.keys(c)) {
      if (!allowedComponentKeys.has(key)) {
        errors.push({ path: `${path}.${key}`, message: `unknown property "${key}"` });
      }
    }
  }
}

function validateCheckCommand(value: unknown, path: string, errors: ValidationError[]): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push({ path, message: "must be an object" });
    return;
  }

  const cmd = value as Record<string, unknown>;

  if (typeof cmd["command"] !== "string" || cmd["command"].length === 0) {
    errors.push({ path: `${path}.command`, message: "must be a non-empty string" });
  }

  if ("timeout" in cmd) {
    if (typeof cmd["timeout"] !== "number" || cmd["timeout"] < 1000) {
      errors.push({ path: `${path}.timeout`, message: "must be a number >= 1000" });
    }
  }

  const allowedKeys = new Set(["command", "timeout"]);
  for (const key of Object.keys(cmd)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: `${path}.${key}`, message: `unknown property "${key}"` });
    }
  }
}

function validateApproval(value: unknown, errors: ValidationError[]): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push({ path: "approval", message: "must be an object" });
    return;
  }

  const approval = value as Record<string, unknown>;

  if (!("mode" in approval)) {
    errors.push({ path: "approval.mode", message: "is required" });
  } else if (approval["mode"] !== "required" && approval["mode"] !== "off") {
    errors.push({ path: "approval.mode", message: 'must be "required" or "off"' });
  }

  if ("exemptPaths" in approval) {
    validateStringArray(approval["exemptPaths"], "approval.exemptPaths", errors);
  }

  const allowedKeys = new Set(["mode", "exemptPaths"]);
  for (const key of Object.keys(approval)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: `approval.${key}`, message: `unknown property "${key}"` });
    }
  }
}

function validateChecks(value: unknown, errors: ValidationError[]): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push({ path: "checks", message: "must be an object" });
    return;
  }

  const checks = value as Record<string, unknown>;

  if ("maxRetries" in checks) {
    const val = checks["maxRetries"];
    if (typeof val !== "number" || val < 0 || val > 5 || !Number.isInteger(val)) {
      errors.push({ path: "checks.maxRetries", message: "must be an integer 0-5" });
    }
  }

  if ("defaultTimeout" in checks) {
    const val = checks["defaultTimeout"];
    if (typeof val !== "number" || val < 1000) {
      errors.push({ path: "checks.defaultTimeout", message: "must be a number >= 1000" });
    }
  }

  if ("runOn" in checks) {
    if (checks["runOn"] !== "settle" && checks["runOn"] !== "off") {
      errors.push({ path: "checks.runOn", message: 'must be "settle" or "off"' });
    }
  }

  const allowedKeys = new Set(["maxRetries", "defaultTimeout", "runOn"]);
  for (const key of Object.keys(checks)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: `checks.${key}`, message: `unknown property "${key}"` });
    }
  }
}

function validateRunLog(value: unknown, errors: ValidationError[]): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push({ path: "runLog", message: "must be an object" });
    return;
  }

  const runLog = value as Record<string, unknown>;

  if ("enabled" in runLog && typeof runLog["enabled"] !== "boolean") {
    errors.push({ path: "runLog.enabled", message: "must be a boolean" });
  }

  if ("dir" in runLog && typeof runLog["dir"] !== "string") {
    errors.push({ path: "runLog.dir", message: "must be a string" });
  }

  const allowedKeys = new Set(["enabled", "dir"]);
  for (const key of Object.keys(runLog)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: `runLog.${key}`, message: `unknown property "${key}"` });
    }
  }
}

function validateStringArray(value: unknown, path: string, errors: ValidationError[]): void {
  if (!Array.isArray(value)) {
    errors.push({ path, message: "must be an array" });
    return;
  }

  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") {
      errors.push({ path: `${path}[${i}]`, message: "must be a string" });
    }
  }
}
