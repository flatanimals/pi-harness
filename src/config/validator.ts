/**
 * JSON Schema validation for harness.json using ajv.
 * Validates against schemas/harness.schema.json with clear error messages.
 */

import Ajv, { type ValidateFunction, type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
}

let cachedValidator: ValidateFunction | null = null;

function getValidator(): ValidateFunction {
  if (cachedValidator) return cachedValidator;

  const schemaPath = join(__dirname, "../../schemas/harness.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf-8")) as object;

  const ajv = new Ajv.default({ allErrors: true, verbose: true });
  addFormats.default(ajv);

  cachedValidator = ajv.compile(schema);
  return cachedValidator;
}

export function validateConfig(data: unknown): ValidationResult {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { valid: false, errors: [{ path: "", message: "Config must be an object" }] };
  }

  const validate = getValidator();
  const valid = validate(data);

  if (valid) {
    const errors = [
      ...checkDuplicateComponentNames(data as Record<string, unknown>),
      ...checkHandoffEvalSelection(data as Record<string, unknown>),
      ...checkHandoffReferenceTests(data as Record<string, unknown>),
      ...checkPlanDir(data as Record<string, unknown>),
    ];
    return { valid: errors.length === 0, errors };
  }

  const extraErrors = [
    ...checkHandoffEvalSelection(data as Record<string, unknown>),
    ...checkHandoffReferenceTests(data as Record<string, unknown>),
    ...checkPlanDir(data as Record<string, unknown>),
  ];
  const schemaErrors = isRequireEvalSchemaFailure(validate.errors)
    ? (validate.errors ?? []).filter((err) => {
        const path = err.instancePath ?? "";
        return path !== "/handoff" && !path.startsWith("/handoff/");
      })
    : (validate.errors ?? []);

  if (schemaErrors.length === 0 && extraErrors.length > 0) {
    return { valid: false, errors: extraErrors };
  }

  const errors: ValidationError[] = schemaErrors.map((err: ErrorObject) => {
    const path = err.instancePath ? err.instancePath.slice(1).replace(/\//g, ".") : "";
    let message = err.message ?? "Invalid value";

    if (err.keyword === "additionalProperties") {
      message = `unknown property "${err.params.additionalProperty}"`;
    } else if (err.keyword === "enum") {
      message = `must be one of: ${(err.params.allowedValues as string[]).join(", ")}`;
    } else if (err.keyword === "required") {
      message = `missing required property "${err.params.missingProperty}"`;
    } else if (err.keyword === "type") {
      message = `must be ${err.params.type}`;
    } else if (err.keyword === "minimum") {
      message = `must be >= ${err.params.limit}`;
    } else if (err.keyword === "maximum") {
      message = `must be <= ${err.params.limit}`;
    } else if (err.keyword === "minItems") {
      message = `must have at least ${err.params.limit} item(s)`;
    }

    return { path: path || err.params.missingProperty || "", message };
  });

  return { valid: false, errors: [...errors, ...extraErrors] };
}

const PLAN_DIR_GLOB = /[*?[\]{}]/;

/**
 * Normalize a planDir value the same way the loader does: strip `./` prefixes
 * and trailing slashes. Does not decide whether the result is safe.
 */
export function normalizePlanDir(planDir: string): string {
  return planDir.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * True when `planDir` is a relative subdirectory that cannot widen exemptions
 * to the repository root or escape it.
 */
export function isSafePlanDir(planDir: string): boolean {
  if (typeof planDir !== "string") return false;
  const raw = planDir.trim();
  if (!raw) return false;
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) return false;
  if (PLAN_DIR_GLOB.test(raw)) return false;
  const normalized = normalizePlanDir(raw);
  if (!normalized || normalized === "." || normalized === "..") return false;
  const segments = normalized.split(/[\\/]/);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return true;
}

/** Reject planDir values that would exempt the whole repository or escape it. */
export function checkPlanDir(config: Record<string, unknown>): ValidationError[] {
  if (!("planDir" in config) || config["planDir"] === undefined) return [];
  const value = config["planDir"];
  if (typeof value !== "string" || !isSafePlanDir(value)) {
    return [
      {
        path: "planDir",
        message:
          "planDir must be a relative subdirectory (not '.', empty, absolute, '..', or a glob)",
      },
    ];
  }
  return [];
}

function isRequireEvalSchemaFailure(errors: ErrorObject[] | null | undefined): boolean {
  return (errors ?? []).some((err) => {
    const path = err.instancePath ?? "";
    return path === "/handoff" || path.startsWith("/handoff/");
  });
}

const OVERLAY_CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const OVERLAY_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function overlayDestError(dest: string): string | null {
  if (OVERLAY_CONTROL_CHARS.test(dest)) {
    return "overlay path must not contain NUL or control characters";
  }
  const raw = dest.trim();
  if (!raw) return "overlay path is empty";
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) return `overlay path must be relative: ${dest}`;
  const parts = raw.replace(/\\/g, "/").replace(/^\.\//, "").split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return `overlay path escapes the verification tree: ${dest}`;
  }
  if (parts.some((part) => part === ".git")) return `overlay path must not target .git: ${dest}`;
  if (parts.some((part) => OVERLAY_PROTOTYPE_KEYS.has(part))) {
    return `overlay path must not use a prototype key: ${dest}`;
  }
  return null;
}

/** Reject unsafe overlay destinations in handoff.referenceTests.files. */
export function checkHandoffReferenceTests(config: Record<string, unknown>): ValidationError[] {
  const handoff = config["handoff"];
  if (typeof handoff !== "object" || handoff === null || Array.isArray(handoff)) return [];
  const referenceTests = (handoff as Record<string, unknown>)["referenceTests"];
  if (typeof referenceTests !== "object" || referenceTests === null || Array.isArray(referenceTests)) {
    return [];
  }
  const files = (referenceTests as Record<string, unknown>)["files"];
  if (typeof files !== "object" || files === null || Array.isArray(files)) return [];
  const errors: ValidationError[] = [];
  for (const dest of Object.keys(files as Record<string, unknown>)) {
    const message = overlayDestError(dest);
    if (message) errors.push({ path: `handoff.referenceTests.files.${dest}`, message });
  }
  return errors;
}

/** `requireEval: true` needs at least one tag or case id. Empty arrays do not count. */
export function checkHandoffEvalSelection(config: Record<string, unknown>): ValidationError[] {
  const handoff = config["handoff"];
  if (typeof handoff !== "object" || handoff === null || Array.isArray(handoff)) return [];
  const record = handoff as Record<string, unknown>;
  if (record["requireEval"] !== true) return [];

  const tags = Array.isArray(record["evalTags"])
    ? record["evalTags"].filter((t) => typeof t === "string" && t.length > 0)
    : [];
  const ids = Array.isArray(record["evalCaseIds"])
    ? record["evalCaseIds"].filter((t) => typeof t === "string" && t.length > 0)
    : [];
  if (tags.length > 0 || ids.length > 0) return [];

  return [
    {
      path: "handoff.requireEval",
      message:
        "handoff.requireEval is true but neither handoff.evalTags nor handoff.evalCaseIds is set",
    },
  ];
}

function checkDuplicateComponentNames(config: Record<string, unknown>): ValidationError[] {
  const errors: ValidationError[] = [];
  const components = config["components"];

  if (!Array.isArray(components)) return errors;

  const names = new Set<string>();
  for (let i = 0; i < components.length; i++) {
    const component = components[i] as { name?: string } | undefined;
    const name = component?.name;
    if (typeof name === "string") {
      if (names.has(name)) {
        errors.push({
          path: `components[${i}].name`,
          message: `duplicate component name "${name}"`,
        });
      }
      names.add(name);
    }
  }

  return errors;
}
