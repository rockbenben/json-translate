import { JSON_PREVIEW_CHARS as PREVIEW_SIZE_LIMIT } from "@/app/lib/largeTextPolicy";
import { collectJsonStringLeaves } from "@/app/lib/translation/formats/jsonStringLeaves";
import JSON5 from "json5";
import { JSONPath } from "jsonpath-plus";
import type { JsonObject, JsonPathNode, JsonValue, KeyMapping } from "@/app/types";
import { inspectJsonNumbers, maskInexactRecordIds } from "@/app/lib/translation/formats/jsonNumbers";
import type { JsonPlaceholderMode } from "@/app/lib/translation/formats/jsonPlaceholders";
import { isAmbiguousJsonPathKey, queryJsonNodePath, splitTopLevelCommas } from "@/app/utils/jsonPathUtils";
import { isJsonObject, preprocessJson } from "@/app/utils/jsonUtils";
import { activeFieldMappings, resolveFieldMappings, type MappingIssue } from "./jsonFieldMapping";
import { inspectSelectiveJson } from "./selectiveJson";

export type TranslateMode = "allKeys" | "nodeKeys" | "keyMapping" | "selectiveKey" | "i18nMode";

export interface JsonPreviewItem {
  path: string;
  value: string;
  targetPath?: string;
}

export type JsonConfigStatus =
  | "ready"
  | "emptySelection"
  | "invalidConfig"
  | "structureMismatch"
  | "missingI18nSource";

export interface JsonInspection {
  format: "JSON" | "JSON5" | "invalid";
  canFormat: boolean;
  totalStrings: number | null;
  matchedCount: number | null;
  missingMappingTargets: number;
  ambiguousMapping: boolean;
  mappingIssue?: MappingIssue;
  previewItems: JsonPreviewItem[];
  placeholderCount: number;
  numberWarning: { kind: "unsafe" | "rounded"; detail: string } | null;
  configStatus: JsonConfigStatus;
  suggestedMode: TranslateMode | null;
  topLevelNodePaths: string[];
  i18nSourceField: string;
  tooLargeForPreview: boolean;
}

export interface InspectJsonParams {
  sourceText: string;
  translateMode: TranslateMode;
  sourceLanguage: string;
  targetLangs: string[];
  nodeKeysPath: string;
  showSimpleInput: boolean;
  simpleInputKey: string;
  keyMappings: KeyMapping[];
  selectiveStartKey: string;
  selectiveField: string;
  placeholderMode: JsonPlaceholderMode;
}

const PREVIEW_DEPTH_LIMIT = 64;
const MAX_PREVIEW_ITEMS = 60;
const MAX_NODE_CHIPS = 16;
const MAX_PAIR_ROWS = 2000;
const PLACEHOLDER_HINT_REGEX = /\{\{[^{}\r\n]+\}\}|\{[^{}\r\n]+\}/;

function exceedsPreviewDepth(root: JsonValue): boolean {
  const pending = [{ value: root, depth: 0 }];
  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (depth >= PREVIEW_DEPTH_LIMIT) return true;
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object") {
        pending.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return false;
}

const isRecordShape = (root: JsonValue): boolean =>
  isJsonObject(root) &&
  Object.values(root).some((record) => isJsonObject(record) && Object.values(record).some((v) => typeof v === "string"));

const isI18nShape = (root: JsonValue, sourceField: string): boolean => {
  let found = false;
  const walk = (node: JsonValue): void => {
    if (found || typeof node !== "object" || node === null) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const record = node as Record<string, JsonValue>;
    if (typeof record[sourceField] === "string") {
      found = true;
      return;
    }
    Object.values(record).forEach(walk);
  };
  walk(root);
  return found;
};

const formatDisplayPath = (rawPath: string): string => {
  if (!rawPath || rawPath === "$") return "$";
  return rawPath.replace(/^\$\./, "").replace(/^\$/, "");
};

const extractTopLevelNodePaths = (root: JsonValue): string[] => {
  if (!isJsonObject(root)) return [];
  const paths: string[] = [];
  for (const key of Object.keys(root)) {
    if (isAmbiguousJsonPathKey(key)) continue;
    paths.push(`$['${key}']`);
    if (paths.length >= MAX_NODE_CHIPS) break;
  }
  return paths;
};

export function selectNodeStrings(holder: { v: JsonValue }, paths: string[]): JsonPathNode[] | undefined {
  const leaves: JsonPathNode[] = [];
  const seen = new WeakMap<object, Set<string>>();
  let matched = false;
  for (const path of paths) {
    const matches = queryJsonNodePath(path, holder.v);
    if (!matches) return undefined;
    for (const match of matches) {
      matched = true;
      const nodes = typeof match.value === "object" && match.value !== null
        ? JSONPath({ path: "$..*", json: match.value, resultType: "all" }) as JsonPathNode[]
        : [match];
      for (const hit of nodes) {
        if (typeof hit.value !== "string") continue;
        const node = hit.parent == null ? { ...hit, parent: holder, parentProperty: "v" } : hit;
        const keys = seen.get(node.parent) ?? new Set<string>();
        const key = String(node.parentProperty);
        if (keys.has(key)) continue;
        keys.add(key);
        seen.set(node.parent, keys);
        leaves.push(hit === match ? node : { ...node, path: match.path + node.path.slice(1) });
      }
    }
  }
  return matched ? leaves : undefined;
}

export function inspectJsonSource(params: InspectJsonParams): JsonInspection | null {
  const {
    sourceText,
    translateMode,
    sourceLanguage,
    targetLangs,
    nodeKeysPath,
    showSimpleInput,
    simpleInputKey,
    keyMappings,
    selectiveStartKey,
    selectiveField,
    placeholderMode,
  } = params;

  if (!sourceText.trim()) return null;

  const i18nSourceField = sourceLanguage === "auto" ? "en" : sourceLanguage;

  const emptyInspection: JsonInspection = {
    format: "JSON",
    canFormat: false,
    totalStrings: null,
    matchedCount: null,
    missingMappingTargets: 0,
    ambiguousMapping: false,
    previewItems: [],
    placeholderCount: 0,
    numberWarning: null,
    configStatus: "ready",
    suggestedMode: null,
    topLevelNodePaths: [],
    i18nSourceField,
    tooLargeForPreview: false,
  };
  if (sourceText.length > PREVIEW_SIZE_LIMIT) return { ...emptyInspection, tooLargeForPreview: true };

  let parsed: JsonValue;
  let format: "JSON" | "JSON5" | "invalid" = "JSON";
  try {
    parsed = JSON.parse(sourceText) as JsonValue;
  } catch {
    try {
      parsed = preprocessJson(sourceText);
      format = "JSON5";
    } catch {
      return { ...emptyInspection, format: "invalid", configStatus: "invalidConfig" };
    }
  }

  // JSON.parse accepts deeper documents than pretty-printing or JSONPath can traverse.
  if (exceedsPreviewDepth(parsed)) return { ...emptyInspection, format, tooLargeForPreview: true };

  const numInfo = inspectJsonNumbers(sourceText);
  const numberWarning = numInfo.unsafe
    ? { kind: "unsafe" as const, detail: numInfo.unsafe }
    : numInfo.rounded
      ? { kind: "rounded" as const, detail: numInfo.rounded }
      : null;

  const canFormat = !numberWarning && sourceText.trim() !== JSON.stringify(parsed, null, 2);

  const stringLeaves = collectJsonStringLeaves({ v: parsed });
  const totalStrings = stringLeaves.length;
  const topLevelNodePaths = extractTopLevelNodePaths(parsed);

  let missingMappingTargets = 0;
  let ambiguousMapping = false;
  let mappingIssue: MappingIssue | undefined;
  let matchedItems: JsonPreviewItem[] = [];
  let configStatus: JsonConfigStatus = "ready";
  let suggestedMode: TranslateMode | null = null;

  if (translateMode === "allKeys") {
    matchedItems = stringLeaves.map(({ path, value }) => ({ path: formatDisplayPath(path), value }));
    if (matchedItems.length === 0) configStatus = "emptySelection";
  } else if (translateMode === "nodeKeys") {
    const paths = splitTopLevelCommas(nodeKeysPath).map((p) => p.trim()).filter(Boolean);
    if (paths.length === 0) {
      configStatus = "emptySelection";
    } else {
      const leaves = selectNodeStrings({ v: parsed }, paths);
      if (!leaves) configStatus = "invalidConfig";
      else {
        matchedItems = leaves.map((node) => ({ path: formatDisplayPath(node.path), value: node.value as string }));
        if (!leaves.length) configStatus = "emptySelection";
      }
    }
  } else if (translateMode === "keyMapping") {
    const mappings = activeFieldMappings(showSimpleInput, simpleInputKey, keyMappings);
    const { pairs, missingCount, ambiguous, issue } = resolveFieldMappings(parsed, mappings);
    missingMappingTargets = missingCount;
    ambiguousMapping = ambiguous;
    mappingIssue = issue;
    if (!mappings.length) configStatus = "emptySelection";
    else if (issue || !pairs.length) configStatus = "invalidConfig";
    else {
      matchedItems = pairs.map(({ input, output, value }) => ({
        path: formatDisplayPath(input.path),
        value,
        targetPath: input.path === output.path ? undefined : formatDisplayPath(output.path),
      }));
    }
  } else if (translateMode === "selectiveKey") {
    const inspection = inspectSelectiveJson(parsed, selectiveStartKey);
    if (!inspection.supported) {
      configStatus = "structureMismatch";
      suggestedMode = isI18nShape(parsed, i18nSourceField) ? "i18nMode" : "allKeys";
    } else if (inspection.startMissing) {
      configStatus = "invalidConfig";
    } else {
      const keys = selectiveField
        .replace(/，/g, ",")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
      if (keys.length === 0) {
        configStatus = "emptySelection";
      } else {
        const rootRecord = parsed as Record<string, Record<string, JsonValue>>;
        const objectKeys = Object.keys(rootRecord);
        const startIdx = selectiveStartKey ? objectKeys.indexOf(selectiveStartKey) : 0;
        const relevantKeys = startIdx === -1 ? objectKeys : objectKeys.slice(startIdx);
        let anyMissingField = false;
        for (const fieldKey of keys) {
          const foundForField = relevantKeys
            .map((entryKey) => ({
              entryKey,
              val: isJsonObject(rootRecord[entryKey]) ? rootRecord[entryKey][fieldKey] : undefined,
            }))
            .filter((entry): entry is { entryKey: string; val: string } => typeof entry.val === "string");
          if (foundForField.length === 0) {
            anyMissingField = true;
            break;
          }
          for (const entry of foundForField) {
            matchedItems.push({ path: `${entry.entryKey}.${fieldKey}`, value: entry.val });
          }
        }
        if (anyMissingField) {
          configStatus = "invalidConfig";
          matchedItems = [];
        }
      }
    }
  } else if (translateMode === "i18nMode") {
    let sourceFieldFound = false;
    const collect = (obj: JsonValue, prefix: string): void => {
      if (typeof obj !== "object" || obj === null) return;
      if (Array.isArray(obj)) {
        obj.forEach((child, idx) => collect(child, `${prefix}[${idx}]`));
        return;
      }
      const record = obj as Record<string, JsonValue>;
      const sourceVal = record[i18nSourceField];
      if (typeof sourceVal === "string") {
        sourceFieldFound = true;
        if (targetLangs.some((lang) => record[lang] == null)) {
          const pathPrefix = prefix ? `${prefix}.` : "";
          matchedItems.push({ path: `${pathPrefix}${i18nSourceField}`, value: sourceVal });
        }
      }
      for (const [k, v] of Object.entries(record)) {
        if (typeof v === "object" && v !== null) {
          collect(v, prefix ? `${prefix}.${k}` : k);
        }
      }
    };
    collect(parsed, "");
    if (!sourceFieldFound) {
      configStatus = "missingI18nSource";
      suggestedMode = isRecordShape(parsed) ? "selectiveKey" : "allKeys";
    }
  }

  let placeholderCount = 0;
  if (placeholderMode !== "off") {
    for (const item of matchedItems) {
      if (PLACEHOLDER_HINT_REGEX.test(item.value)) placeholderCount++;
    }
  }

  return {
    format,
    canFormat,
    totalStrings,
    matchedCount: matchedItems.length,
    missingMappingTargets,
    ambiguousMapping,
    mappingIssue,
    previewItems: matchedItems.slice(0, MAX_PREVIEW_ITEMS),
    placeholderCount,
    numberWarning,
    configStatus,
    suggestedMode,
    topLevelNodePaths,
    i18nSourceField,
    tooLargeForPreview: false,
  };
}

export type JsonSegment = string | number;

export interface JsonLeafPair {
  id: string;
  path: string;
  segments: JsonSegment[];
  source: string;
  translated: string;
  changed: boolean;
}

export interface JsonPairsExtraction {
  pairs: JsonLeafPair[];
  total: number;
  changedCount: number;
  truncated: boolean;
}

const getAtSegments = (root: JsonValue | undefined, segments: JsonSegment[]): JsonValue | undefined => {
  let cur: JsonValue | undefined = root;
  for (const seg of segments) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (typeof seg !== "number") return undefined;
      cur = cur[seg];
    } else {
      if (typeof seg !== "string" || !Object.hasOwn(cur, seg)) return undefined;
      cur = cur[seg];
    }
  }
  return cur;
};

export const formatSegmentsPath = (segments: JsonSegment[]): string => {
  if (segments.length === 0) return "$";
  return segments
    .map((seg, idx) => (typeof seg === "number" ? `[${seg}]` : idx === 0 ? seg : `.${seg}`))
    .join("");
};

export function extractJsonLeafPairs(
  sourceText: string,
  translatedText: string,
  options?: { i18nSourceField?: string },
): JsonPairsExtraction {
  if (!translatedText.trim() || translatedText.length > PREVIEW_SIZE_LIMIT) {
    return { pairs: [], total: 0, changedCount: 0, truncated: translatedText.length > PREVIEW_SIZE_LIMIT };
  }

  let targetRoot: JsonValue;
  try {
    targetRoot = JSON.parse(translatedText) as JsonValue;
  } catch {
    return { pairs: [], total: 0, changedCount: 0, truncated: false };
  }
  let sourceRoot: JsonValue | undefined;
  if (sourceText.trim() && sourceText.length <= PREVIEW_SIZE_LIMIT) {
    try {
      sourceRoot = JSON.parse(sourceText) as JsonValue;
    } catch {
      try {
        sourceRoot = preprocessJson(sourceText);
      } catch {
        sourceRoot = undefined;
      }
    }
  }

  const pairs: JsonLeafPair[] = [];
  let total = 0;
  let changedCount = 0;
  let truncatedByDepth = false;
  const i18nSourceField = options?.i18nSourceField;

  const walk = (node: JsonValue, segments: JsonSegment[]): void => {
    if (typeof node === "string") {
      total++;
      const sameSlot = getAtSegments(sourceRoot, segments);
      let sourceVal = typeof sameSlot === "string" ? sameSlot : "";
      if (sameSlot === undefined && i18nSourceField && segments.length > 0 && typeof segments[segments.length - 1] === "string") {
        const parentSlot = getAtSegments(sourceRoot, segments.slice(0, -1));
        if (parentSlot && isJsonObject(parentSlot) && typeof parentSlot[i18nSourceField] === "string") {
          sourceVal = parentSlot[i18nSourceField] as string;
        }
      }
      const changed = sourceVal !== "" ? sourceVal !== node : true;
      if (changed) changedCount++;
      if (pairs.length < MAX_PAIR_ROWS) {
        pairs.push({
          id: JSON.stringify(segments),
          path: formatSegmentsPath(segments),
          segments: [...segments],
          source: sourceVal,
          translated: node,
          changed,
        });
      }
      return;
    }

    if (typeof node !== "object" || node === null) return;
    if (segments.length >= PREVIEW_DEPTH_LIMIT) {
      truncatedByDepth = true;
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], [...segments, i]);
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      walk(value, [...segments, key]);
    }
  };

  walk(targetRoot, []);

  return {
    pairs,
    total,
    changedCount,
    truncated: truncatedByDepth || total > MAX_PAIR_ROWS,
  };
}

type StringPatch = { value?: string; children?: Map<JsonSegment, StringPatch>; edit?: TextEdit };
type PatchFrame = { patch?: StringPatch; array: boolean; index: number; key?: string };

function addStringPatch(root: StringPatch, path: JsonSegment[], value: string): StringPatch {
  let patch = root;
  for (const key of path) {
    const children = patch.children ??= new Map<JsonSegment, StringPatch>();
    let child = children.get(key);
    if (!child) children.set(key, child = {});
    patch = child;
  }
  patch.value = value;
  return patch;
}

const JSON_TOKENS = /"(?:[^"\\]+|\\[\s\S])*"|[{}\[\],:]|[^"{}\[\],:\s]+/g;

/** Patch validated scalar paths in one scan, retaining whitespace, numeric literals and duplicate keys. */
function applyStringPatches(text: string, root: StringPatch, targets: StringPatch[]): string {
  if (!targets.length) return text;
  const stack: PatchFrame[] = [];
  for (const { 0: token, index: start } of text.matchAll(JSON_TOKENS)) {
    const parent = stack.at(-1);
    if (token === "}" || token === "]") { stack.pop(); continue; }
    if (token === ",") {
      if (parent) { parent.index++; parent.key = undefined; }
      continue;
    }
    if (token === ":") continue;
    if (parent && !parent.array && parent.key === undefined) {
      parent.key = parent.patch?.children ? JSON.parse(token) as string : "";
      continue;
    }
    const patch = parent ? parent.patch?.children?.get(parent.array ? parent.index : parent.key!) : root;
    if (token === "{" || token === "[") {
      stack.push({ patch, array: token === "[", index: 0 });
    } else if (patch?.value !== undefined) {
      // JSON.parse resolves duplicates to their final occurrence.
      patch.edit = { start, end: start + token.length, text: JSON.stringify(patch.value) };
    }
  }
  const edits = targets.flatMap(patch => patch.edit ? [patch.edit] : []);
  return applyTextEdits(text, edits);
}

function applyTextEdits(text: string, edits: TextEdit[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    parts.push(text.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

export function updateJsonAtSegments(jsonText: string, segments: JsonSegment[], nextValue: string): string | null {
  try {
    const current = getAtSegments(JSON.parse(jsonText), segments);
    if (typeof current !== "string") return null;
    if (current === nextValue) return jsonText;
    const root: StringPatch = {};
    return applyStringPatches(jsonText, root, [addStringPatch(root, segments, nextValue)]);
  } catch {
    return null;
  }
}

export type I18nRetryWrite = { path: JsonSegment[]; source: string; language: string; value: string };

type TextEdit = { start: number; end: number; text: string };
type RetryWriteback = { text: string; conflicts: I18nRetryWrite[] };
type DraftContainer =
  | { kind: "array"; value: JsonValue[]; index: number }
  | {
      kind: "object";
      value: JsonObject;
      key?: string;
      keySpacing?: string;
      keyStart?: number;
      removedPrefixEnd?: number;
      fills?: Map<string, I18nRetryWrite>;
      replacements?: Map<string, TextEdit>;
    };

const recordScopeSegment = (segment: JsonSegment) => (typeof segment === "number" ? "[]" : `[${JSON.stringify(segment)}]`);

type ReadRecordId = (record: JsonObject) => string | number | null | undefined;

function createRecordIdReader(text: string, root: JsonValue, useStringIds: boolean): ReadRecordId {
  const inexact = new WeakSet<JsonObject>();
  const maskedText = maskInexactRecordIds(text, (key) => Object.hasOwn(JSON5.parse(`{${key}:null}`), "id"));
  if (maskedText !== text) {
    // The second parse preserves structure and duplicate-key semantics. Only
    // inexact numeric IDs become null, so other numeric fields are unaffected.
    const pending: [JsonValue, JsonValue][] = [[root, preprocessJson(maskedText)]];
    while (pending.length > 0) {
      const [value, masked] = pending.pop()!;
      if (Array.isArray(value) && Array.isArray(masked)) {
        value.forEach((child, index) => {
          if (child !== null && typeof child === "object") pending.push([child, masked[index]]);
        });
      } else if (isJsonObject(value) && isJsonObject(masked)) {
        if (typeof value.id === "number" && masked.id === null) inexact.add(value);
        for (const [key, child] of Object.entries(value)) {
          if (child !== null && typeof child === "object") pending.push([child, masked[key]]);
        }
      }
    }
  }
  return (record) => {
    if (!Object.hasOwn(record, "id")) return undefined;
    const { id } = record;
    if (typeof id === "number") return Number.isSafeInteger(id) && !inexact.has(record) ? id : null;
    if (!useStringIds) return undefined;
    return typeof id === "string" && id.trim() ? id : null;
  };
}

function matchNamedRecord(
  source: JsonValue,
  draft: JsonValue,
  path: JsonSegment[],
  readSourceId: ReadRecordId,
  readDraftId: ReadRecordId,
): JsonObject | undefined {
  for (let depth = 0; ; depth++) {
    if (!isJsonObject(source) || !isJsonObject(draft)) return undefined;
    const sourceId = readSourceId(source);
    if (sourceId === null || sourceId !== readDraftId(draft)) return undefined;
    if (depth === path.length) return draft;

    const key = path[depth];
    if (typeof key !== "string" || !Object.hasOwn(source, key) || !Object.hasOwn(draft, key)) return undefined;
    source = source[key];
    draft = draft[key];
  }
}

type RecordAnchor = { key: string; parent?: RecordAnchor; duplicate: boolean };

type ArrayRecordFrame = {
  value: JsonValue;
  scope: string;
  anchor?: RecordAnchor;
  identified: boolean;
};

function indexArrayRecords(
  root: JsonValue,
  sourceField: string,
  scopes: ReadonlySet<string>,
  prefixes: ReadonlySet<string>,
  readRecordId: ReadRecordId,
) {
  const index = new Map<string, Map<string, JsonObject | null>>();
  const keys = new Map<JsonObject, { key: string; anchor?: RecordAnchor }>();
  const anchors = new Map<string, RecordAnchor>();
  const pending: ArrayRecordFrame[] = [{ value: root, scope: "", identified: false }];
  while (pending.length > 0) {
    const { value, scope, anchor, identified } = pending.pop()!;
    if (Array.isArray(value)) {
      const childScope = scope + "[]";
      if (prefixes.has(childScope)) {
        for (const child of value) pending.push({ value: child, scope: childScope, anchor, identified: false });
      }
    } else if (isJsonObject(value)) {
      const id = readRecordId(value);
      if (id === null) continue;
      let recordAnchor = anchor;
      if (id !== undefined) {
        const key = (anchor?.key ?? "") + JSON.stringify([scope, id]);
        recordAnchor = anchors.get(key);
        if (recordAnchor) {
          recordAnchor.duplicate = true;
        } else {
          recordAnchor = { key, parent: anchor, duplicate: false };
          anchors.set(key, recordAnchor);
        }
      }
      const recordIdentified = identified || id !== undefined;
      const source = value[sourceField];
      if (scopes.has(scope) && (recordIdentified || typeof source === "string")) {
        const key = recordIdentified ? `id:${recordAnchor?.key}` : `source:${recordAnchor?.key ?? ""}:${JSON.stringify(source)}`;
        let records = index.get(scope);
        if (!records) {
          records = new Map();
          index.set(scope, records);
        }
        keys.set(value, { key, anchor: recordAnchor });
        records.set(key, records.has(key) ? null : value);
      }
      for (const key of Object.keys(value)) {
        const childScope = scope + recordScopeSegment(key);
        if (prefixes.has(childScope)) {
          pending.push({ value: value[key], scope: childScope, anchor: recordAnchor, identified: recordIdentified });
        }
      }
    }
  }
  const getKey = (record: JsonObject) => {
    const identity = keys.get(record);
    for (let anchor = identity?.anchor; anchor; anchor = anchor.parent) {
      if (anchor.duplicate) return undefined;
    }
    return identity?.key;
  };
  return { index, getKey };
}

export function applyI18nRetryWrites(
  jsonText: string,
  sourceText: string,
  sourceField: string,
  writes: I18nRetryWrite[],
  targetLanguages: readonly string[] = [],
  { undo, existing }: { undo?: "machine" | "draft"; existing?: Set<I18nRetryWrite> } = {},
): RetryWriteback {
  if (writes.length === 0) return { text: jsonText, conflicts: [] };
  const root = JSON.parse(jsonText) as JsonValue;
  const sourceJson = preprocessJson(sourceText);
  // Indonesian uses "id" for translation text. Numeric IDs still identify records.
  const useStringIds = sourceField !== "id" && !targetLanguages.includes("id");
  const readSourceId = createRecordIdReader(sourceText, sourceJson, useStringIds);
  const readDraftId = createRecordIdReader(jsonText, root, useStringIds);
  const arrayScopes = new Map<I18nRetryWrite, string>();
  const scopes = new Set<string>();
  const prefixes = new Set<string>();
  for (const write of writes) {
    if (!write.path.some((segment) => typeof segment === "number")) continue;
    let scope = "";
    for (const segment of write.path) {
      scope += recordScopeSegment(segment);
      prefixes.add(scope);
    }
    arrayScopes.set(write, scope);
    scopes.add(scope);
  }
  const sourceRecords = scopes.size ? indexArrayRecords(sourceJson, sourceField, scopes, prefixes, readSourceId) : undefined;
  const draftRecords = scopes.size ? indexArrayRecords(root, sourceField, scopes, prefixes, readDraftId) : undefined;

  const conflicts: I18nRetryWrite[] = [];
  const fillsByObject = new Map<JsonObject, Map<string, I18nRetryWrite>>();
  for (const write of writes) {
    const { path, source, language } = write;
    const original = getAtSegments(sourceJson, path);
    if (original === undefined || !isJsonObject(original) || original[sourceField] !== source) {
      conflicts.push(write);
      continue;
    }
    const scope = arrayScopes.get(write);
    let parent: JsonValue | undefined;
    if (undo === "machine") {
      parent = getAtSegments(root, path);
    } else if (scope === undefined) {
      parent = matchNamedRecord(sourceJson, root, path, readSourceId, readDraftId);
    } else {
      // The offset can move. An explicit ID must match uniquely before a target
      // can count as filled; only anonymous records use a source-text key.
      const key = sourceRecords?.getKey(original);
      if (key !== undefined && sourceRecords?.index.get(scope)?.get(key) === original) {
        const candidate = draftRecords?.index.get(scope)?.get(key);
        if (candidate && draftRecords?.getKey(candidate) === key) parent = candidate;
      }
    }
    if (parent === undefined || !isJsonObject(parent)) {
      conflicts.push(write);
      continue;
    }
    if (undo) {
      if (original[language] != null || typeof parent[language] !== "string") continue;
    } else if (Object.hasOwn(parent, language) && parent[language] != null) {
      existing?.add(write);
      continue;
    } else if (parent[sourceField] !== source) {
      conflicts.push(write);
      continue;
    }
    let fills = fillsByObject.get(parent);
    if (!fills) {
      fills = new Map();
      fillsByObject.set(parent, fills);
    }
    fills.set(language, write);
  }
  if (fillsByObject.size === 0) return { text: jsonText, conflicts };

  const resultsByObject = new Map<JsonObject, { edits: TextEdit[]; conflicts: I18nRetryWrite[] }>();
  const containers: DraftContainer[] = [];
  let skippedDepth = 0;
  let tokenEnd = 0;
  // Follow the parsed tree while locating edits in the original text. A later
  // duplicate object replaces the earlier offsets, just as JSON.parse does.
  for (const { 0: token, index: start } of jsonText.matchAll(JSON_TOKENS)) {
    const previousEnd = tokenEnd;
    tokenEnd = start + token.length;
    const opens = token === "{" || token === "[";
    const closes = token === "}" || token === "]";
    if (skippedDepth > 0) {
      if (opens) skippedDepth++;
      if (closes) skippedDepth--;
      continue;
    }
    if (closes) {
      const container = containers.pop();
      if (container?.kind === "object" && container.fills) {
        const edits = [...(container.replacements?.values() ?? [])];
        const additions: string[] = [];
        const unresolved: I18nRetryWrite[] = [];
        for (const [key, write] of container.fills) {
          if (!Object.hasOwn(container.value, key)) {
            additions.push((container.keySpacing ?? "") + JSON.stringify(key) + ": " + JSON.stringify(write.value));
          } else if (!container.replacements?.has(key)) {
            unresolved.push(write);
          }
        }
        if (additions.length > 0) {
          const text = (container.keySpacing === undefined ? "" : ",") + additions.join(",");
          edits.push({ start: previousEnd, end: previousEnd, text });
        }
        resultsByObject.set(container.value, { edits, conflicts: unresolved });
      }
      continue;
    }

    const parent = containers.at(-1);
    if (token === ",") {
      if (parent?.kind === "array") parent.index++;
      if (parent?.kind === "object") parent.key = undefined;
      continue;
    }
    if (token === ":") continue;
    if (parent?.kind === "object" && parent.key === undefined) {
      parent.key = JSON.parse(token) as string;
      parent.keyStart = previousEnd;
      parent.keySpacing ??= jsonText.slice(previousEnd, start);
      continue;
    }

    const key = parent?.kind === "object" ? parent.key : undefined;
    if (undo && parent?.kind === "object" && key !== undefined && token.startsWith('"')) {
      const write = parent.fills?.get(key);
      if (write) {
        const original = getAtSegments(sourceJson, write.path);
        let edit = { start, end: tokenEnd, text: "null" };
        if (original !== undefined && isJsonObject(original) && !Object.hasOwn(original, key)) {
          // Remove the preceding comma, or the following one for leading properties.
          const from = parent.keyStart!;
          const first = jsonText[from - 1] === "{" || parent.removedPrefixEnd === from;
          const end = first ? tokenEnd + (/^\s*,/.exec(jsonText.slice(tokenEnd))?.[0].length ?? 0) : tokenEnd;
          if (first) parent.removedPrefixEnd = end;
          edit = { start: first ? from : from - 1, end, text: "" };
        }
        (parent.replacements ??= new Map()).set(key, edit);
      }
    } else if (parent?.kind === "object" && key !== undefined && token === "null") {
      const write = parent.fills?.get(key);
      if (write) {
        (parent.replacements ??= new Map()).set(key, { start, end: tokenEnd, text: JSON.stringify(write.value) });
      }
    }
    if (!opens) continue;

    const value = !parent ? root : parent.kind === "array" ? parent.value[parent.index]
      : key !== undefined && Object.hasOwn(parent.value, key) ? parent.value[key] : undefined;
    if (token === "[" && Array.isArray(value)) {
      containers.push({ kind: "array", value, index: 0 });
    } else if (token === "{" && value !== undefined && isJsonObject(value)) {
      containers.push({ kind: "object", value, fills: fillsByObject.get(value) });
    } else {
      skippedDepth = 1;
    }
  }

  const edits: TextEdit[] = [];
  for (const [object, fills] of fillsByObject) {
    const result = resultsByObject.get(object);
    if (result) {
      edits.push(...result.edits);
      conflicts.push(...result.conflicts);
    } else {
      conflicts.push(...fills.values());
    }
  }
  return { text: applyTextEdits(jsonText, edits), conflicts };
}

// Array offsets cease to identify a row after a review edit. Match unique IDs or
// unchanged rows first. A single remaining anonymous pair can still be matched.
function reviewedArrayPositions(before: JsonValue[], draft: JsonValue[]): (number | undefined)[] {
  const identity = (row: JsonValue) => {
    if (isJsonObject(row) && (typeof row.id === "string" || Number.isSafeInteger(row.id))) return "id:" + JSON.stringify(row.id);
    return "row:" + JSON.stringify(row);
  };
  if (JSON.stringify(before) === JSON.stringify(draft)) return before.map((_, i) => i);
  const oldKeys = before.map(identity);
  const newKeys = draft.map(identity);
  const uniqueIndices = (keys: string[]) => {
    const indices = new Map<string, number | undefined>();
    keys.forEach((key, i) => indices.set(key, indices.has(key) ? undefined : i));
    return indices;
  };
  const oldRows = uniqueIndices(oldKeys);
  const newRows = uniqueIndices(newKeys);
  const positions = oldKeys.map(key => oldRows.get(key) === undefined ? undefined : newRows.get(key));
  const missing = positions.indexOf(undefined);
  if (before.length === draft.length && missing >= 0 && positions.lastIndexOf(undefined) === missing && oldKeys[missing].startsWith("row:")) {
    const used = new Set(positions);
    const free = newKeys.findIndex((key, i) => !used.has(i) && key.startsWith("row:"));
    if (free === missing) positions[missing] = free;
  }
  return positions;
}

/** Apply only changed machine values whose original target is still present in the draft. */
export function mergeReviewedJson(base: string, recovered: string, draft: string) {
  if (draft === base) return { text: recovered, conflicts: 0 };
  const patches: StringPatch = {};
  const targets: StringPatch[] = [];
  let conflicts = 0;
  const edited = JSON.parse(draft) as JsonValue;
  function visit(before: JsonValue | undefined, after: JsonValue, reviewed: JsonValue | undefined, path: JsonSegment[]) {
    if (before === after) return;
    if (typeof after === "string") {
      if (reviewed === after) return;
      if (reviewed === before && before !== undefined) {
        targets.push(addStringPatch(patches, path, after));
        return;
      }
      // A multiline value retries as one unit. Keep edits only on the lines they affect.
      if (typeof before === "string" && typeof reviewed === "string" && before.includes("\n")) {
        const original = before.split("\n");
        const translated = after.split("\n");
        const lines = reviewed.split("\n");
        if (original.length === translated.length && original.length === lines.length) {
          let conflict = false;
          original.forEach((line, i) => {
            if (lines[i] === line) lines[i] = translated[i];
            else if (translated[i] !== line && lines[i] !== translated[i]) conflict = true;
          });
          const merged = lines.join("\n");
          if (merged !== reviewed) targets.push(addStringPatch(patches, path, merged));
          if (conflict) conflicts++;
          return;
        }
      }
      conflicts++;
      return;
    }
    if (Array.isArray(after) && Array.isArray(before)) {
      const rows = Array.isArray(reviewed) ? reviewed : [];
      const positions = reviewedArrayPositions(before, rows);
      after.forEach((value, i) => {
        const pos = positions[i];
        visit(before[i], value, pos === undefined ? undefined : rows[pos], [...path, pos ?? i]);
      });
    } else if (isJsonObject(after) && before !== undefined && isJsonObject(before)) {
      for (const key of Object.keys(after)) {
        visit(before[key], after[key], reviewed !== undefined && isJsonObject(reviewed) && Object.hasOwn(reviewed, key) ? reviewed[key] : undefined, [...path, key]);
      }
    }
  }
  visit(JSON.parse(base), JSON.parse(recovered), edited, []);
  return { text: applyStringPatches(draft, patches, targets), conflicts };
}
