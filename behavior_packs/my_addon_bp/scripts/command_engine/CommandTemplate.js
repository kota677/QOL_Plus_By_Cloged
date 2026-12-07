import { isPlainObject } from "./types.js";

export const TEMPLATE_VARIABLE_TYPES = [
  "player",
  "number",
  "integer",
  "coords",
  "string",
  "enum",
];

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

// Disallow characters that can break out of arguments or inject unintended syntax
const FORBIDDEN_VALUE_CHARS = /[\r\n\0\x01-\x1f\x7f;`$|&<>]/;

function isValidSingleCoordToken(token) {
  // Supports absolute number (12, -3.5), relative (~, ~5, ~-2.5), local (^, ^1, ^-0.5)
  if (/^[~^]$/.test(token)) return true;
  if (/^[~^]?-?\d+(\.\d+)?$/.test(token)) {
    const numericPart = token.replace(/^[~^]/, "");
    return Number.isFinite(Number(numericPart));
  }
  return false;
}

function validateAndFormatByType(name, rawValue, def) {
  const type = def?.type ?? "string";
  if (!TEMPLATE_VARIABLE_TYPES.includes(type)) {
    return { ok: false, error: `Unsupported variable type "${type}" for "${name}".` };
  }

  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    if (def?.defaultValue !== undefined && def?.defaultValue !== null && String(def.defaultValue).trim() !== "") {
      rawValue = def.defaultValue;
    } else if (def?.required !== false) {
      return { ok: false, error: `Missing required variable "${name}".` };
    } else {
      return { ok: true, formatted: "" };
    }
  }

  const strVal = String(rawValue).trim();

  if (FORBIDDEN_VALUE_CHARS.test(strVal)) {
    return {
      ok: false,
      error: `Variable "${name}" contains unsafe characters.`,
    };
  }

  if (type === "number" || type === "integer") {
    const num = Number(strVal);
    if (!Number.isFinite(num)) {
      return { ok: false, error: `Variable "${name}" must be a valid number.` };
    }
    if (type === "integer" && !Number.isInteger(num)) {
      return { ok: false, error: `Variable "${name}" must be an integer.` };
    }
    if (typeof def?.min === "number" && num < def.min) {
      return { ok: false, error: `Variable "${name}" must be >= ${def.min}.` };
    }
    if (typeof def?.max === "number" && num > def.max) {
      return { ok: false, error: `Variable "${name}" must be <= ${def.max}.` };
    }
    return { ok: true, formatted: String(num) };
  }

  if (type === "coords") {
    const parts = strVal.split(/\s+/);
    if (parts.length !== 3 || !parts.every(isValidSingleCoordToken)) {
      return {
        ok: false,
        error: `Variable "${name}" must be 3 valid coordinates (e.g. "100 64 -20" or "~ ~1 ~").`,
      };
    }
    return { ok: true, formatted: parts.join(" ") };
  }

  if (type === "player") {
    // Allow Bedrock target selectors (@s, @p, @a, @r, @e) or safe player names
    if (/^@[saerp]$/.test(strVal)) {
      return { ok: true, formatted: strVal };
    }
    if (/^@[saerp]\[[^\[\]\r\n;]+\]$/.test(strVal)) {
      return { ok: true, formatted: strVal };
    }
    if (!/^[a-zA-Z0-9_ .-]{1,32}$/.test(strVal)) {
      return {
        ok: false,
        error: `Variable "${name}" is not a valid player name or Bedrock selector.`,
      };
    }
    // Quote gamertags with spaces so Bedrock parses as a single player argument
    const safePlayer = strVal.includes(" ") ? `"${strVal}"` : strVal;
    return { ok: true, formatted: safePlayer };
  }

  if (type === "enum") {
    const allowed = Array.isArray(def?.allowedValues) ? def.allowedValues.map(String) : [];
    if (allowed.length === 0 || !allowed.includes(strVal)) {
      return {
        ok: false,
        error: `Variable "${name}" must be one of: ${allowed.join(", ")}.`,
      };
    }
    return { ok: true, formatted: strVal };
  }

  // type === "string"
  if (def?.pattern) {
    const regex = def.pattern instanceof RegExp ? def.pattern : new RegExp(def.pattern);
    if (!regex.test(strVal)) {
      return {
        ok: false,
        error: `Variable "${name}" does not match expected pattern.`,
      };
    }
  }

  // Escape embedded double quotes; quote if spaces exist and option isn't disabled
  const escaped = strVal.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const formatted =
    /\s/.test(escaped) && def?.quoteIfSpaced !== false ? `"${escaped}"` : escaped;
  return { ok: true, formatted };
}

export class CommandTemplate {
  extractVariables(template) {
    if (typeof template !== "string") return [];
    const found = [];
    const seen = new Set();
    let match;
    const regex = new RegExp(PLACEHOLDER_REGEX.source, "g");
    while ((match = regex.exec(template)) !== null) {
      const name = match[1];
      if (!seen.has(name)) {
        seen.add(name);
        found.push(name);
      }
    }
    return found;
  }

  hasPlaceholders(template) {
    return typeof template === "string" && new RegExp(PLACEHOLDER_REGEX.source).test(template);
  }

  /**
   * Validates variable definitions and renders a command safely.
   * Rejects execution whenever any required variable is missing or invalid.
   *
   * @param {string} template
   * @param {Record<string, any>} values
   * @param {Array<{ name: string, type: string, required?: boolean, defaultValue?: any, min?: number, max?: number, allowedValues?: string[], pattern?: string | RegExp, quoteIfSpaced?: boolean }>} definitions
   */
  render(template, values = {}, definitions = []) {
    if (typeof template !== "string" || !template.trim()) {
      return { ok: false, errors: ["Template command string cannot be empty."] };
    }

    if (values !== undefined && values !== null && !isPlainObject(values)) {
      return { ok: false, errors: ["Template values must be a plain object."] };
    }

    const placeholders = this.extractVariables(template);
    const defMap = new Map();
    if (Array.isArray(definitions)) {
      for (const def of definitions) {
        if (def && typeof def.name === "string") {
          defMap.set(def.name, def);
        }
      }
    }

    const errors = [];
    const resolvedMap = new Map();

    for (const varName of placeholders) {
      const def = defMap.get(varName) ?? { name: varName, type: "string", required: true };
      const rawVal = values ? values[varName] : undefined;
      const result = validateAndFormatByType(varName, rawVal, def);
      if (!result.ok) {
        errors.push(result.error);
      } else {
        resolvedMap.set(varName, result.formatted);
      }
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const rendered = template.replace(PLACEHOLDER_REGEX, (_, varName) => {
      return resolvedMap.get(varName) ?? "";
    });

    // Final safety check against leftover unresolved braces
    if (/\{\{|\}\}/.test(rendered)) {
      return {
        ok: false,
        errors: ["Rendered command still contains malformed template braces."],
      };
    }

    return {
      ok: true,
      command: rendered.replace(/\s{2,}/g, " ").trim(),
      resolvedValues: Object.fromEntries(resolvedMap),
    };
  }
}
