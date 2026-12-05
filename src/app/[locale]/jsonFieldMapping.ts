import { JSONPath } from "jsonpath-plus";
import type { JsonPathNode, JsonValue, KeyMapping } from "@/app/types";
import { filterObjectPropertyMatches, pairingAncestors, splitTopLevelCommas } from "@/app/utils/jsonPathUtils";

export function simpleMappingKeys(text: string) {
  return new Set(splitTopLevelCommas(text).map((key) => key.trim()).filter(Boolean));
}

export function activeFieldMappings(simple: boolean, keys: string, mappings: KeyMapping[]) {
  return simple
    ? Array.from(simpleMappingKeys(keys), (key) => ({ inputKey: key, outputKey: key }))
    : mappings.filter(({ inputKey, outputKey }) => inputKey && outputKey);
}

type FieldPair = { input: JsonPathNode; output: JsonPathNode; value: string };
export type MappingIssue = { kind: "mappingTargetConflict" | "mappingTargetType"; detail: string };

export function resolveFieldMappings(json: JsonValue, mappings: Pick<KeyMapping, "inputKey" | "outputKey">[]) {
  const nodesByKey = new Map<string, JsonPathNode[]>();
  const nodesForKey = (key: string) => {
    const cached = nodesByKey.get(key);
    if (cached) return cached;
    const matches = JSONPath({ path: `$..${key}`, json, resultType: "all" }) as JsonPathNode[];
    const nodes = filterObjectPropertyMatches(matches, key);
    nodesByKey.set(key, nodes);
    return nodes;
  };

  const pairs: FieldPair[] = [];
  const missingTargets = new Set<string>();
  const writers = new Map<JsonPathNode["parent"], Map<string, JsonPathNode>>();
  let ambiguous = false;
  let issue: MappingIssue | undefined;

  for (const { inputKey, outputKey } of mappings) {
    const inputs = nodesForKey(inputKey);
    if (!inputs.length) continue;
    const outputs = nodesForKey(outputKey);
    const ancestor = pairingAncestors(inputKey, outputKey);
    const byAncestor = new Map(outputs.map((node) => [ancestor.output(node.path), node]));
    if (byAncestor.size !== outputs.length) {
      ambiguous = true;
      continue;
    }
    for (const input of inputs) {
      if (typeof input.value !== "string") continue;
      const output = byAncestor.get(ancestor.input(input.path));
      if (!output) {
        missingTargets.add(JSON.stringify([input.path, outputKey]));
        continue;
      }
      if (output.value !== null && typeof output.value !== "string") {
        issue = { kind: "mappingTargetType", detail: `${input.path} → ${output.path}` };
        break;
      }
      let byProperty = writers.get(output.parent);
      if (!byProperty) {
        byProperty = new Map();
        writers.set(output.parent, byProperty);
      }
      const previous = byProperty.get(output.parentProperty);
      if (previous) {
        if (previous.parent === input.parent && previous.parentProperty === input.parentProperty) continue;
        issue = { kind: "mappingTargetConflict", detail: `${previous.path}, ${input.path} → ${output.path}` };
        break;
      }
      byProperty.set(output.parentProperty, input);
      pairs.push({ input, output, value: input.value });
    }
    // A blocking error prevents every write, including pairs collected before it.
    if (issue) return { pairs: [], missingCount: 0, ambiguous: false, issue };
  }
  return { pairs, missingCount: missingTargets.size, ambiguous, issue };
}
