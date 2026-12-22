import type { JsonObject, JsonValue } from "@/app/types";

export type JsonValueKind = "string" | "number" | "boolean" | "null" | "object" | "array";

export const canUseJsonResult = (hasOutput: boolean, sourceIsCurrent: boolean, hasPrecisionRisk: boolean): boolean =>
  hasOutput && sourceIsCurrent && !hasPrecisionRisk;

export const getValueKind = (value: JsonValue): JsonValueKind => {
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "array";
  return "object";
};

export const formatValuePreview = (value: JsonValue, objectSummary: "count" | "keys" = "count"): string => {
  if (typeof value === "string") {
    const singleLine = value.replace(/\s+/g, " ").trim();
    if (singleLine.length <= 34) return `"${singleLine}"`;
    return `"${singleLine.slice(0, 33)}…"`;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    try {
      const compact = JSON.stringify(value);
      if (compact.length <= 36) return compact;
    } catch {
      // Fallback below
    }
    return `[${value.length} items]`;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return "{}";
  try {
    const compact = JSON.stringify(value);
    if (compact.length <= 36) return compact;
  } catch {
    // Fallback below
  }
  if (objectSummary === "keys") {
    const shown = keys.slice(0, 2).join(", ");
    return keys.length > 2 ? "{" + shown + ", …}" : "{" + shown + "}";
  }
  return `{${keys.length} keys}`;
};

export const areJsonValuesEqual = (a: JsonValue, b: JsonValue): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => areJsonValuesEqual(item, b[idx]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.hasOwn(b, key) && areJsonValuesEqual(a[key], b[key]));
};

export const setOwnProp = (obj: JsonObject, key: string, value: JsonValue): void => {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

export function safeStringify(value: JsonValue, indent: 0 | 2 | 4): { text: string; error: boolean } {
  try {
    return { text: JSON.stringify(value, null, indent), error: false };
  } catch {
    return { text: "", error: true };
  }
}
