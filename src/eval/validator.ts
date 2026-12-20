/**
 * JSON Schema validation for `.pi/evals.json` suite config and eval cases.
 */

import Ajv, { type ValidateFunction, type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ValidationError, ValidationResult } from "../config/validator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

let cachedSuiteValidator: ValidateFunction | null = null;
let cachedCaseValidator: ValidateFunction | null = null;
let schemaRoot: Record<string, unknown> | null = null;

function loadSchema(): Record<string, unknown> {
  if (schemaRoot) return schemaRoot;
  const schemaPath = join(__dirname, "../../schemas/evals.schema.json");
  schemaRoot = JSON.parse(readFileSync(schemaPath, "utf-8")) as Record<string, unknown>;
  return schemaRoot;
}

function formatErrors(errors: ErrorObject[] | null | undefined): ValidationError[] {
  return (errors ?? []).map((err: ErrorObject) => {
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
    } else if (err.keyword === "const") {
      message = `must be ${JSON.stringify(err.params.allowedValue)}`;
    } else if (err.keyword === "oneOf") {
      message = "must match exactly one grader/action schema";
    } else if (err.keyword === "pattern") {
      message = `must match pattern ${err.params.pattern}`;
    } else if (err.keyword === "minItems") {
      message = `must have at least ${err.params.limit} item(s)`;
    }

    return { path: path || (err.params.missingProperty as string) || "", message };
  });
}

function getSuiteValidator(): ValidateFunction {
  if (cachedSuiteValidator) return cachedSuiteValidator;
  const schema = loadSchema();
  const ajv = new Ajv.default({ allErrors: true, verbose: true });
  addFormats.default(ajv);
  cachedSuiteValidator = ajv.compile(schema);
  return cachedSuiteValidator;
}

function getCaseValidator(): ValidateFunction {
  if (cachedCaseValidator) return cachedCaseValidator;
  const schema = loadSchema();
  const definitions = schema["definitions"] as Record<string, unknown>;
  const caseSchema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    definitions,
    ...((definitions["evalCase"] as object) ?? {}),
  };
  const ajv = new Ajv.default({ allErrors: true, verbose: true });
  addFormats.default(ajv);
  cachedCaseValidator = ajv.compile(caseSchema);
  return cachedCaseValidator;
}

export function validateSuiteConfig(data: unknown): ValidationResult {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { valid: false, errors: [{ path: "", message: "Suite config must be an object" }] };
  }
  const validate = getSuiteValidator();
  const valid = validate(data);
  if (valid) return { valid: true, errors: [] };
  return { valid: false, errors: formatErrors(validate.errors) };
}

export function validateEvalCase(data: unknown): ValidationResult {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { valid: false, errors: [{ path: "", message: "Eval case must be an object" }] };
  }
  const validate = getCaseValidator();
  const valid = validate(data);
  if (valid) return { valid: true, errors: [] };
  return { valid: false, errors: formatErrors(validate.errors) };
}

/** Reset cached validators (tests only). */
export function clearEvalValidatorCache(): void {
  cachedSuiteValidator = null;
  cachedCaseValidator = null;
  schemaRoot = null;
}
