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
    const errors = checkDuplicateComponentNames(data as Record<string, unknown>);
    return { valid: errors.length === 0, errors };
  }

  const errors: ValidationError[] = (validate.errors ?? []).map((err: ErrorObject) => {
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

  return { valid: false, errors };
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
