import { collectJsonPaths, collectStringFieldNames, preprocessJson } from "@/app/utils/jsonUtils";
import { inspectJsonSource } from "./jsonInspector";
import { inspectSelectiveJson } from "./selectiveJson";

type Request = Omit<Parameters<typeof inspectJsonSource>[0], "sourceText"> & { source: string };

export function run({ source, ...options }: Request) {
  const sourceInspection = source ? inspectJsonSource({ sourceText: source, ...options }) : null;
  const quickPickKeys = options.translateMode === "keyMapping" ? collectStringFieldNames(source) : [];
  const nodeSuggestions = options.translateMode === "nodeKeys" ? collectJsonPaths(source, { stringsOnly: true, includeContainers: true }) : [];
  let selectiveSuggestions = null;
  if (options.translateMode === "selectiveKey" && source.trim()) {
    try {
      selectiveSuggestions = inspectSelectiveJson(preprocessJson(source), options.selectiveStartKey);
    } catch {
      // Incomplete JSON has no suggestions.
    }
  }
  return { sourceInspection, quickPickKeys, nodeSuggestions, selectiveSuggestions };
}
