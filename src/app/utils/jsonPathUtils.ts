/**
 * 过滤 JSONPath 结果:数字键名("1","2"…)会同时匹配对象属性和数组索引。
 * 调用方全部用 resultType:"all" 查询,节点自带 parent —— Array.isArray(parent)
 * 即可【精确】区分数组索引与对象属性,无需启发式。旧版按"父键名暗示数组
 * (content/items/list/data/…)"的子串启发式判断,把 {"data":{"1":"Alice"}}
 * 这类 ID-map 的真实对象属性误杀成数组索引(报 invalidPathKey),又把
 * 不在名单内的父键(rows)下的真数组索引漏过去当属性编辑。
 */

import { JSONPath } from "jsonpath-plus";
import type { JsonPathNode, JsonValue } from "@/app/types";

export const IDENTIFIER_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const formatPathSegment = (key: string): string => (IDENTIFIER_KEY_RE.test(key) ? `.${key}` : `['${key}']`);

const NUMERIC_KEY_REGEX = /^\d+$/;

// jsonpath-plus can interpret a quoted object key as path syntax after tokenization.
const AMBIGUOUS_JSON_PATH_KEY = /[\[\]'"\\;^]|%@%|%%@@%%|#\d|^(?:\*|\.\.|\$|~|-?\d*:-?\d*(?::-?\d*)?)$|^(?:$|`|@|\??\()|@[\w$\-]+\(/;

const isAmbiguousQuotedSelector = (selector: string, key: string): boolean => {
  if (!AMBIGUOUS_JSON_PATH_KEY.test(key)) return false;

  const segments = JSONPath.toPathArray("$" + selector);
  if (segments.length !== 2 || segments[0] !== "$") return true;
  const property = segments[1];
  return property !== "'" + key + "'" && property !== '"' + key + '"' && !(key === "" && property === "");
};

export const isAmbiguousJsonPathKey = (key: string): boolean =>
  /[\[\]'"\\]/.test(key) || isAmbiguousQuotedSelector("['" + key + "']", key);

const QUOTED_PATH_TEXT = /'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/;
const QUOTED_PATH_MEMBER = new RegExp("^(?:" + QUOTED_PATH_TEXT.source + ")$");
const QUOTE_OR_COMMA = new RegExp(QUOTED_PATH_TEXT.source + "|,", "g");
const QUOTED_PATH_TEXT_AT = new RegExp(QUOTED_PATH_TEXT.source, "y");
const PATH_EXPRESSION_HEAD = /\s*\??\(/y;
const PATH_REGEX_LITERAL = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[dgimsuvy]*/y;

function matchPathTextAt(pattern: RegExp, path: string, index: number): number | undefined {
  pattern.lastIndex = index;
  return pattern.test(path) ? pattern.lastIndex : undefined;
}

function findPathRegexEnd(path: string, start: number, index: number): number | undefined {
  if (start >= 0 && /[(,=:\[!|?{;+*%<>~&^-]$/.test(path.slice(start, index).trimEnd())) {
    return matchPathTextAt(PATH_REGEX_LITERAL, path, index);
  }
  return undefined;
}

const splitBracketUnion = (body: string): string[] => {
  const members: string[] = [];
  let start = 0;
  for (const match of body.matchAll(QUOTE_OR_COMMA)) {
    if (match[0] !== ",") continue;
    members.push(body.slice(start, match.index));
    start = match.index + 1;
  }
  members.push(body.slice(start));
  return members;
};

const isBracketOperator = (token: string | number | undefined): boolean =>
  typeof token === "string" && (/^\??\(/.test(token) || /^-?\d*:-?\d*(?::-?\d*)?$/.test(token));

function normalizeBracketSelector(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed === "*" || /^-?\d+$/.test(trimmed) || isBracketOperator(trimmed)) return trimmed;
  if (!body.includes(",")) return body;

  const members = splitBracketUnion(body).map((member) => member.trim());
  if (members.length === 1) return body;
  if (members.some((member) => !member)) return undefined;
  if (members.some((member) => /['"]/.test(member)) && !members.every((member) => QUOTED_PATH_MEMBER.test(member))) {
    return undefined;
  }
  // jsonpath-plus treats padding in a bare union member as part of its key.
  return members.join(",");
}

type SelectorSpan = { start: number; end: number };

export const normalizeJsonNodePath = (path: string, selectors?: SelectorSpan[]): string | undefined => {
  const quotedSelector = /\[\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*\]/y;
  let depth = 0;
  let bracketStart = 0;
  let allowsNestedBrackets = false;
  let explicitWildcards = 0;
  let normalized = "";
  let copiedThrough = 0;

  for (let index = 0; index < path.length; index++) {
    const char = path[index];
    if (char === "[") {
      if (depth === 0) {
        bracketStart = index + 1;
        allowsNestedBrackets = matchPathTextAt(PATH_EXPRESSION_HEAD, path, bracketStart) !== undefined;
        quotedSelector.lastIndex = index;
        const match = quotedSelector.exec(path);
        if (match) {
          const selector = "[" + match[0].slice(1, -1).trim() + "]";
          if (isAmbiguousQuotedSelector(selector, match[1] ?? match[2])) return undefined;
          normalized += path.slice(copiedThrough, index);
          selectors?.push({ start: normalized.length, end: normalized.length + selector.length });
          normalized += selector;
          copiedThrough = quotedSelector.lastIndex;
          index = quotedSelector.lastIndex - 1;
          continue;
        }
      } else if (!allowsNestedBrackets) {
        return undefined;
      }
      depth++;
    } else if (char === "]") {
      if (depth === 0) return undefined;
      if (depth === 1) {
        const body = normalizeBracketSelector(path.slice(bracketStart, index));
        if (body === undefined) return undefined;
        if (body === "*") explicitWildcards++;
        normalized += path.slice(copiedThrough, bracketStart - 1);
        if (body === "*" || isBracketOperator(body) || body.includes(",")) {
          selectors?.push({ start: normalized.length, end: normalized.length + body.length + 2 });
        }
        normalized += "[" + body;
        copiedThrough = index;
      }
      depth--;
    } else if (depth > 0 && (char === "'" || char === '"')) {
      const end = matchPathTextAt(QUOTED_PATH_TEXT_AT, path, index);
      if (end === undefined) return undefined;
      index = end - 1;
    } else if (depth > 0 && allowsNestedBrackets && char === "/") {
      const end = findPathRegexEnd(path, bracketStart, index);
      if (end !== undefined) index = end - 1;
    } else if (depth === 0 && char === "*" && (index === 0 || path[index - 1] === ".")
      && (index + 1 === path.length || /[.\[]/.test(path[index + 1]))) {
      explicitWildcards++;
      const star = normalized.length + index - copiedThrough;
      const afterDot = index > 0 && path[index - 2] !== ".";
      selectors?.push({ start: star - Number(afterDot), end: star + 1 });
    } else if (depth === 0 && (index === 0 || path[index - 1] === ".") && (char === "(" || char === "?")
      && matchPathTextAt(PATH_EXPRESSION_HEAD, path, index) !== undefined) {
      return undefined;
    }
  }

  if (depth !== 0) return undefined;
  normalized += path.slice(copiedThrough);
  if (/[*]/.test(normalized) && JSONPath.toPathArray(normalized).filter((step) => step === "*").length !== explicitWildcards) {
    return undefined;
  }
  return normalized;
};

const queryPath = (path: string, json: JsonValue): JsonPathNode[] =>
  JSONPath({ path, json, resultType: "all" }) as JsonPathNode[];

function wildcardUnion(matches: JsonPathNode[]): string {
  const parents = new Set(matches.map(({ parent }) => parent));
  let unused = "__wildcard__";
  while (Array.from(parents).some((parent) => Object.hasOwn(parent, unused) || Object.hasOwn(parent, "*," + unused))) {
    unused += "_";
  }
  // A union evaluates its wildcard as an operator. The other member is absent.
  return "[*," + unused + "]";
}

function isSingleFilterSelector(selector: string): boolean {
  if (!selector.startsWith("?(") || !selector.endsWith(")")) return false;
  let depth = 0;
  for (let index = 1; index < selector.length; index++) {
    const ch = selector[index];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return index === selector.length - 1;
    } else if (ch === "'" || ch === '"') {
      const end = matchPathTextAt(QUOTED_PATH_TEXT_AT, selector, index);
      if (end === undefined) return false;
      index = end - 1;
    } else if (ch === "/") {
      const end = findPathRegexEnd(selector, 1, index);
      if (end !== undefined) index = end - 1;
    }
  }
  return false;
}

function filterIsShadowed(prefix: string, selector: string, matches: JsonPathNode[], json: JsonValue): boolean {
  const parents = new Map<JsonPathNode["parent"], Set<string>>();
  for (const node of matches) {
    if (node.parentProperty === selector) parents.set(node.parent, new Set());
  }
  if (parents.size === 0) return false;
  for (const node of matches) parents.get(node.parent)?.add(node.parentProperty);

  // Evaluate the same predicate with a spelling that cannot match a literal key.
  let predicate = selector.slice(2, -1);
  let alternate: string;
  do {
    predicate = "(" + predicate + ")";
    alternate = "?(" + predicate + ")";
  } while (Array.from(parents.keys()).some((parent) => Object.hasOwn(parent, alternate)));

  const expected = new Map(Array.from(parents.keys(), (parent) => [parent, new Set<string>()]));
  try {
    for (const node of queryPath(prefix + "[" + alternate + "]", json)) {
      expected.get(node.parent)?.add(node.parentProperty);
    }
  } catch {
    return true;
  }
  return Array.from(parents).some(([parent, keys]) => {
    const selected = expected.get(parent)!;
    return selected.size !== keys.size || Array.from(keys).some((key) => !selected.has(key));
  });
}

export const queryJsonNodePath = (rawPath: string, json: JsonValue): JsonPathNode[] | undefined => {
  const selectors: SelectorSpan[] = [];
  const path = normalizeJsonNodePath(rawPath, selectors);
  if (path === undefined) return undefined;

  let checked = "";
  let end = 0;
  try {
    for (const span of selectors) {
      const prefix = checked + path.slice(end, span.start);
      checked = prefix + path.slice(span.start, span.end);
      end = span.end;
      const selector = JSONPath.toPathArray(checked).at(-1);
      if (selector === undefined || (selector !== "*" && !isBracketOperator(selector) && !/^['"]/.test(selector) && !selector.includes(","))) continue;

      // Query through the selector itself so a later child cannot hide shadowing.
      const matches = queryPath(checked, json);
      if (selector === "*" && matches.some((node) => node.parentProperty === "*" && Object.keys(node.parent).length > 1)) {
        checked = prefix + wildcardUnion(matches);
        continue;
      }
      if (isSingleFilterSelector(selector) ? filterIsShadowed(prefix, selector, matches, json)
        : selector !== "*" && matches.some((node) => node.parentProperty === selector)) return undefined;
      if (end === path.length) return matches;
    }
    return queryPath(checked + path.slice(end), json);
  } catch {
    return undefined;
  }
};

/** Keep explicit root paths; bare field names (including "$schema") stay recursive. */
export const resolveJsonFieldPath = (path: string): string => /^\$(?:\.|\[|$)/.test(path) ? path : `$..${path}`;

export const filterObjectPropertyMatches = <T extends { parent: unknown }>(results: T[], keyName: string): T[] => {
  // 末段非纯数字时对象属性与数组索引不可能混淆,原样返回。
  // 点分 key("en.prompt")取末段判断 —— JSONPath 匹配的叶节点键是末段。
  const lastSegment = keyName.split(".").pop() ?? keyName;
  if (!NUMERIC_KEY_REGEX.test(lastSegment)) return results;
  return results.filter((result) => !Array.isArray(result.parent));
};

/**
 * 按【顶层】逗号(半角/全角)拆分用户输入的多路径串。方括号内的逗号是
 * JSONPath 合法的 bracket union($.book[0,1].title / tags[0,2]),naive 的
 * split(/,|，/) 会把 union 劈成 "tags[0" + "2]" —— jsonpath-plus 静默容忍
 * 畸形片段,结果只命中一半节点还报成功。JSONTranslator nodeKeys 与
 * JSONNodeEdit 共用。
 */
export const splitTopLevelCommas = (s: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let expressionStart = -1;
  for (let index = 0; index < s.length; index++) {
    const ch = s[index];
    if (ch === "[") {
      if (depth === 0) {
        expressionStart = matchPathTextAt(PATH_EXPRESSION_HEAD, s, index + 1) === undefined ? -1 : index + 1;
      }
      depth++;
    } else if (ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth > 0 && (ch === "'" || ch === '"' || ch === "/")) {
      const end = ch === "/" ? findPathRegexEnd(s, expressionStart, index) : matchPathTextAt(QUOTED_PATH_TEXT_AT, s, index);
      if (end !== undefined) index = end - 1;
    }
    if ((ch === "," || ch === "，") && depth === 0) {
      parts.push(s.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
};

// 把映射 key("prompt"、"en.prompt"、"en[0].x"、"items[*].en")拆成有序段
// 列表:点分段 + 括号段按出现位置展开("en[0].x" → ["en","[0]","x"])。
const keySegments = (key: string): string[] => key.match(/\[[^\]]*\]|[^.[\]]+/g) ?? [];

const stripTrailingSegments = (path: string, count: number): string => {
  let out = path;
  for (let i = 0; i < count; i++) {
    out = out.replace(/\[[^[\]]*\]$/, "");
  }
  return out;
};

/**
 * 结构化配对的祖先路径函数对(json-value-transformer / JSONTranslator
 * keyMapping 的 input/output 同记录配对)。
 *
 * 剥多少段?只剥两个 key【公共前缀之后】的差异后缀段:
 *   - 只剥一段会让 "en.prompt"→"ar.prompt" 得到 $[0]['en'] vs
 *     $[0]['ar'],永不相等 → 配对数 0,transformer 预设整体空转;
 *   - 按 key 全段数剥会把 "items[*].en"→"items[*].ar" 的
 *     通配段也剥掉 —— [*] 匹配出的下标【就是记录身份】,全剥后所有记录
 *     坍缩到 $,Map 只剩最后一个节点,静默跨记录错配。
 * 公共前缀(含通配段)保留、差异后缀剥除,两类输入都正确。
 */
export const pairingAncestors = (inputKey: string, outputKey: string): { input: (path: string) => string; output: (path: string) => string } => {
  const inSegs = keySegments(inputKey);
  const outSegs = keySegments(outputKey);
  let common = 0;
  while (common < inSegs.length && common < outSegs.length && inSegs[common] === outSegs[common]) common++;
  const inStrip = inSegs.length - common;
  const outStrip = outSegs.length - common;
  return {
    input: (path: string) => stripTrailingSegments(path, inStrip),
    output: (path: string) => stripTrailingSegments(path, outStrip),
  };
};
