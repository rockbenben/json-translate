"use client";

import React, { useDeferredValue, useMemo, useState } from "react";
import {
  Alert,
  App,
  Button,
  Card,
  Collapse,
  ConfigProvider,
  Flex,
  Form,
  Input,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
  Typography,
  theme,
} from "antd";
import {
  ApartmentOutlined,
  CodeOutlined,
  ColumnWidthOutlined,
  ControlOutlined,
  CopyOutlined,
  DownOutlined,
  DownloadOutlined,
  ExportOutlined,
  FileTextOutlined,
  FormatPainterOutlined,
  GlobalOutlined,
  ImportOutlined,
  InfoCircleOutlined,
  MergeCellsOutlined,
  OrderedListOutlined,
  SwapOutlined,
  TableOutlined,
  UndoOutlined,
  UpOutlined,
} from "@ant-design/icons";
import dynamic from "next/dynamic";
import { JSONPath } from "jsonpath-plus";
import { useTranslations } from "next-intl";
import { getLangDir } from "rtl-detect";
import TranslationSettingsExport from "@/app/components/TranslationSettingsExport";
import type { JsonPathNode, JsonValue, KeyMapping, ValidMapping } from "@/app/types";
import { useCopyToClipboard } from "@/app/hooks/useCopyToClipboard";
import { useParseJson } from "@/app/hooks/useParseJson";
import useFileUpload from "@/app/hooks/useFileUpload";
import { useLocalStorage } from "@/app/hooks/useLocalStorage";
import { useTextStats } from "@/app/hooks/useTextStats";
import { useExportFilename } from "@/app/hooks/useExportFilename";
import { useFileExport } from "@/app/hooks/useFileExport";
import { useRevealResult } from "@/app/hooks/useRevealResult";
import {
  estimateZipBytes,
  finalizeBatchZip,
  ZIP_MAX_ESTIMATED_BYTES,
  type ZipEntry,
  zipEntriesBytes,
} from "@/app/hooks/translation/batchZip";
import {
  applyRemoveCharsToLines,
  describeError,
  describeExport,
  downloadFile,
  getFileTypePresetConfig,
  isAbortError,
  isCascadedAbort,
  isNetworkError,
  joinLanguageCount,
} from "@/app/utils";
import KeyMappingInput from "@/app/components/KeyMappingInput";
import JSONFieldInput from "@/app/components/JSONFieldInput";
import { collectJsonPaths, collectStringFieldNames, isJsonObject, preprocessJson, stripJsonWrapper } from "@/app/utils/jsonUtils";
import { filterObjectPropertyMatches, pairingAncestors, queryJsonNodePath, splitTopLevelCommas } from "@/app/utils/jsonPathUtils";
import { inspectSelectiveJson } from "./selectiveJson";
import { inspectJsonNumbers } from "@/app/lib/translation/formats/jsonNumbers";
import type { TranslationTiming } from "@/app/lib/translation/pipeline";
import { createTranslationHistoryRecorder } from "@/app/lib/storage/translationHistory";
import { jsonValuePolicy, type JsonPlaceholderMode } from "@/app/lib/translation/formats/jsonPlaceholders";
import { useLanguageOptions } from "@/app/components/languages";
import LanguageSelector from "@/app/components/LanguageSelector";
import ApiStatusBlock from "@/app/components/ApiStatusBlock";
import { useTranslationContext } from "@/app/components/TranslationContext";
import StatsFooter from "@/app/components/StatsFooter";
import ToggleRow from "@/app/components/styled/ToggleRow";
import TranslationProgressStrip from "@/app/components/TranslationProgressStrip";
import AdvancedTranslationSettings from "@/app/components/AdvancedTranslationSettings";
import TranslateFailurePanel from "@/app/components/TranslateFailurePanel";
import UploadSourceCard from "@/app/components/UploadSourceCard";
import { useLockExportFolder } from "@/app/components/ExportFolder";
import JsonLiveStream from "./JsonLiveStream";
import { JsonPairsReview, JsonSideBySideCompare } from "./JsonResultPanels";
import {
  applyI18nRetryWrites,
  formatSegmentsPath,
  inspectJsonSource,
  updateJsonAtSegments,
  type I18nRetryWrite,
  type JsonSegment,
  type TranslateMode,
} from "./jsonInspector";
import styles from "./jsonTranslator.module.css";

const MultiLanguageSettingsModal = dynamic(() => import("@/app/components/MultiLanguageSettingsModal"), { ssr: false });

const { Text } = Typography;
const { TextArea } = Input;

const uploadFileTypes = getFileTypePresetConfig("jsonText");

// JSON 产物的 MIME —— 只有这一份。这不是装饰:ZIP 打包失败时产物会被逐个写出去,
// 那条路上只有条目自带的 mimeType 能说明「这个文件本来是 JSON」(文件名可以被
// 导出命名规则改成别的后缀,只剩文件名能猜的话,JSON 会被当成纯文本存下来)。
const JSON_MIME = "application/json;charset=utf-8";
const SINGLE_EDIT_KEY = "__single__";

type OutputView = "source" | "pairs" | "compare";
type JsonTranslationResult = { text: string; sourceText: string; originalSourceText?: string };

type PendingZip = Pick<Parameters<typeof finalizeBatchZip>[0], "sourceFileName" | "isRetry" | "hasFailures"> & {
  entries: (ZipEntry & { language: string })[];
};

const canStripJsonWrapper = (text: string): boolean => {
  const trimmed = text.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
};

const isValidJsonString = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

const JSONTranslator = () => {
  const tJson = useTranslations("JSONTranslator");
  const tSharedJson = useTranslations("json");
  const tLanguages = useTranslations("languages");
  const parseJson = useParseJson({ warnOnPrecisionLoss: false });
  const t = useTranslations("common");
  const tTranslation = useTranslations("translation");
  const { sourceOptions } = useLanguageOptions();
  const { copyToClipboard } = useCopyToClipboard();
  const exportFile = useFileExport();

  const { message } = App.useApp();
  const { token } = theme.useToken();
  const upload = useFileUpload();
  const { isFileProcessing, multipleFiles, sourceText, setSourceText } = upload;
  const {
    exportSettings,
    importSettings,
    translationMethod,
    sourceLanguage,
    targetLanguage,
    targetLanguages,
    setTargetLanguages,
    useCache,
    setUseCache,
    removeChars,
    setRemoveChars,
    multiLanguageMode,
    setMultiLanguageMode,
    translateBatch,
    translatedText,
    setTranslatedText,
    failedCount,
    failedLines,
    failedLangs,
    failedReason,
    clearFailures,
    markRunHadFailures,
    runHadFailures,
    hadRunFailures,
    runRetry,
    isScopedRetry,
    getActiveTargetLangs,
    isTranslating,
    isDisposed,
    handleLanguageChange,
    handleSwapLanguages,
    requestCancel,
    isCancelRequested,
    runCancelled,
    progressPercent,
    progressInfo,
    runContext,
    resetProgress,
    liveLinesStore,
    clearLiveLines,
    recordLiveLine,
    retryCount,
    setRetryCount,
    requestTimeoutSec,
    setRequestTimeoutSec,
    runTranslation,
    reportLangFailure,
    languageConfigVersion,
  } = useTranslationContext();

  const [pendingZip, setPendingZip] = useState<PendingZip | null>(null);
  const [pendingReviewWrites, setPendingReviewWrites] = useState<I18nRetryWrite[]>([]);
  const [isRetryingZip, setIsRetryingZip] = useState(false);
  const isLocked = isTranslating || isRetryingZip;
  useLockExportFolder(isLocked);

  // 落盘 —— 与 chinese-conversion-directExport 对齐;本文件其余设置本来就全部落盘,
  // 只漏了这一个。
  const [directExport, setDirectExport] = useLocalStorage("json-translate-directExport", false);
  // 默认关：多语言默认仍逐文件落盘，ZIP 只给「一次上百个语种、浏览器会拦
  // 连续下载」的场景。i18nMode 的合并产物本来就只有一份，不受它影响。
  const [zipMultiLanguage, setZipMultiLanguage] = useLocalStorage<boolean>("json-translate-zipMultiLanguage", false);
  const [translationResults, setTranslationResults] = useState<Record<string, JsonTranslationResult>>({});
  const [editedByLang, setEditedByLang] = useState<Record<string, string>>({});
  const [selectedResultLang, setSelectedResultLang] = useState<string | null>(null);

  const [translateMode, setTranslateMode] = useLocalStorage<TranslateMode>("json-translate-mode", "allKeys");
  const [outputView, setOutputView] = useLocalStorage<OutputView>("json-translate-outputView", "source");
  const [scopePreviewOpen, setScopePreviewOpen] = useState(false);
  const [quickPickFilter, setQuickPickFilter] = useState("");

  // Source changes invalidate every result. A change to the target selection
  // also invalidates the merged i18n document because it contains all targets.
  const [seenConfig, setSeenConfig] = useState({ sourceLanguage, version: languageConfigVersion });
  const sourceLanguageChanged = seenConfig.sourceLanguage !== sourceLanguage;
  if (sourceLanguageChanged || seenConfig.version !== languageConfigVersion) {
    setSeenConfig({ sourceLanguage, version: languageConfigVersion });
    setPendingZip(null);
    setPendingReviewWrites([]);
    if (sourceLanguageChanged || translateMode === "i18nMode") {
      setTranslationResults({});
      setEditedByLang({});
      setSelectedResultLang(null);
    } else {
      const allowed = new Set(multiLanguageMode ? targetLanguages : [targetLanguage, SINGLE_EDIT_KEY]);
      setEditedByLang((prev) => {
        const next: Record<string, string> = {};
        let changed = false;
        for (const [k, v] of Object.entries(prev)) {
          if (allowed.has(k)) next[k] = v;
          else changed = true;
        }
        return changed ? next : prev;
      });
    }
  }
  const [placeholderMode, setPlaceholderMode] = useLocalStorage<JsonPlaceholderMode>("json-translate-placeholderMode", "auto");
  const activePlaceholderMode: JsonPlaceholderMode = placeholderMode === "i18next" || placeholderMode === "off" ? placeholderMode : "auto";
  const [nodeKeysPath, setNodeKeysPath] = useLocalStorage("json-translate-nodeKeysPath", "");
  const [showSimpleInput, setShowSimpleInput] = useLocalStorage<boolean>("json-translate-showSimpleInput", true);
  const [simpleInputKey, setSimpleInputKey] = useLocalStorage<string>("json-translate-simpleInputKey", "");
  const [keyMappings, setKeyMappings] = useLocalStorage<KeyMapping[]>("json-translate-keyMappings", [{ inputKey: "", outputKey: "", id: 1 }]);

  const [selectiveStartKey, setSelectiveStartKey] = useLocalStorage("json-translate-selectiveStartKey", "");
  const [selectiveField, setSelectiveField] = useLocalStorage("json-translate-selectiveField", "");
  const [advancedOpen, setAdvancedOpen] = useLocalStorage<boolean>("json-translate-advancedOpen", false);
  const [multiLangModalOpen, setMultiLangModalOpen] = useState(false);
  const { customFileName, setCustomFileName, generateFileName } = useExportFilename("json-translate");

  const deferredSourceText = useDeferredValue(sourceText);
  const sourceStats = useTextStats(sourceText);
  const firstReviewConflict = pendingReviewWrites[0];
  const hasReviewConflicts = pendingReviewWrites.length > 0;
  const showResults = !directExport || pendingZip !== null || hasReviewConflicts;
  const availableResultLangs = useMemo(
    () => (multiLanguageMode && translateMode !== "i18nMode" ? targetLanguages.filter((code) => Boolean(translationResults[code])) : []),
    [multiLanguageMode, translateMode, targetLanguages, translationResults],
  );
  const activeResultLang =
    selectedResultLang && availableResultLangs.includes(selectedResultLang) ? selectedResultLang : (availableResultLangs[0] ?? null);
  const combinedResult = multiLanguageMode && translateMode === "i18nMode" ? translationResults.combined : undefined;
  const singleResult = multiLanguageMode ? combinedResult : translationResults[targetLanguage];
  const activeResult = activeResultLang ? translationResults[activeResultLang] : translatedText ? singleResult : undefined;
  const hasVisibleResult = showResults && Boolean(activeResult);
  const hasBatchResults = Boolean(combinedResult || availableResultLangs.length > 0);
  // 有失败时不自动滚到结果：失败面板在结果上方，滚过去会把「哪几行失败 / 重试」
  // 挤出视野，让一次部分失败看起来像全成功。
  // 取消后保留进度条作为续跑凭据，不把用户带到可能存在的半成品结果上。
  const resultRef = useRevealResult(
    isTranslating,
    hasVisibleResult && !pendingZip && !hasReviewConflicts && !(failedCount > 0 || failedLangs.length > 0 || runHadFailures) && !isCancelRequested(),
  );

  // removeChars must clean ONLY translated TEXT — never keys or JSON structure.
  const applyRemoveChars = (text: string): string => applyRemoveCharsToLines([text], removeChars)[0];

  const i18nSourceField = sourceLanguage === "auto" ? "en" : sourceLanguage;

  // ─── 实时 JSON 探针与字段候选 ──────────────────────────────────────────
  const sourceInspection = useMemo(
    () =>
      inspectJsonSource({
        sourceText: deferredSourceText,
        translateMode,
        sourceLanguage,
        targetLangs: multiLanguageMode ? targetLanguages : [targetLanguage],
        nodeKeysPath,
        showSimpleInput,
        simpleInputKey,
        keyMappings,
        selectiveStartKey,
        selectiveField,
        placeholderMode: activePlaceholderMode,
      }),
    [
      deferredSourceText,
      translateMode,
      sourceLanguage,
      multiLanguageMode,
      targetLanguages,
      targetLanguage,
      nodeKeysPath,
      showSimpleInput,
      simpleInputKey,
      keyMappings,
      selectiveStartKey,
      selectiveField,
      activePlaceholderMode,
    ],
  );

  const quickPickKeys = useMemo(
    () => (translateMode === "keyMapping" && showSimpleInput ? collectStringFieldNames(sourceText) : []),
    [translateMode, showSimpleInput, sourceText],
  );
  const filteredQuickPickKeys = useMemo(() => {
    const query = quickPickFilter.trim().toLowerCase();
    if (!query) return quickPickKeys;
    return quickPickKeys.filter((k) => k.toLowerCase().includes(query));
  }, [quickPickKeys, quickPickFilter]);

  const selectedKeys = useMemo(
    () => new Set(splitTopLevelCommas(simpleInputKey).map((key) => key.trim()).filter(Boolean)),
    [simpleInputKey],
  );
  const selectedNodePaths = useMemo(
    () => new Set(splitTopLevelCommas(nodeKeysPath).map((p) => p.trim()).filter(Boolean)),
    [nodeKeysPath],
  );
  const nodeSuggestions = useMemo(
    () => (translateMode === "nodeKeys" ? collectJsonPaths(sourceText, { stringsOnly: true, includeContainers: true }) : []),
    [sourceText, translateMode],
  );
  const selectiveSuggestions = useMemo(() => {
    if (translateMode !== "selectiveKey" || !sourceText.trim()) return null;
    try {
      return inspectSelectiveJson(preprocessJson(sourceText), selectiveStartKey);
    } catch {
      return null;
    }
  }, [sourceText, translateMode, selectiveStartKey]);
  const selectiveStructureHint = tJson("selectiveStructureHint", {
    allMode: tJson("allKeys"),
    fieldMode: tJson("keyMapping"),
    nodeMode: tJson("nodeKeys"),
  });

  // ─── 收集 → 一次引擎调用 → 回写 ────────────────────────────────────────────
  type CollectedNode = { value: string; write: (v: string) => void };

  const translateCollected = async (
    nodes: CollectedNode[],
    currentTargetLang: string,
    onTiming: (timing: TranslationTiming) => void,
  ) => {
    if (nodes.length === 0) return;
    const softFilled = new Set<number>();
    const valuePolicy = jsonValuePolicy(
      applyRemoveChars,
      tJson("placeholderChanged"),
      activePlaceholderMode,
      tJson("invalidIcuSource"),
    );
    const lines = await translateBatch(
      nodes.map((n) => n.value),
      translationMethod,
      currentTargetLang,
      0,
      1,
      undefined,
      {
        fileName: multipleFiles[0]?.name || "translated.json",
        collectSoftFilled: softFilled,
        valuePolicy,
        onTiming,
        onLineTranslated: (result) => recordLiveLine(result),
      },
      true,
    );
    lines.forEach((v, i) => {
      if (!softFilled.has(i)) nodes[i].write(v);
    });
  };

  const collectI18n = (jsonObject: JsonValue, currentTargetLang: string, retryWrites?: I18nRetryWrite[]): CollectedNode[] => {
    const sourceField = sourceLanguage === "auto" ? "en" : sourceLanguage;
    const nodes: CollectedNode[] = [];
    let sourceFieldFound = false;

    const processObject = (obj: JsonValue, path?: JsonSegment[]) => {
      if (typeof obj !== "object" || obj === null) return;
      if (Array.isArray(obj)) {
        obj.forEach((child, index) => processObject(child, path && [...path, index]));
        return;
      }

      const record = obj as Record<string, JsonValue>;
      const sourceValue = record[sourceField];
      if (typeof sourceValue === "string") {
        sourceFieldFound = true;
        if (record[currentTargetLang] == null) {
          nodes.push({
            value: sourceValue,
            write: (value) => {
              record[currentTargetLang] = value;
              if (path) retryWrites?.push({ path, source: sourceValue, language: currentTargetLang, value });
            },
          });
        }
      }
      for (const [key, value] of Object.entries(record)) {
        processObject(value, path && [...path, key]);
      }
    };

    processObject(jsonObject, retryWrites ? [] : undefined);
    if (!sourceFieldFound) {
      throw new Error(
        `${tJson("i18nSourceFieldMissing", { field: sourceField })} ${t("example")}: \u2066{"key": {"${sourceField}": "text"}}\u2069`,
      );
    }
    return nodes;
  };

  const collectStringLeaves = (jsonObject: JsonValue): CollectedNode[] => {
    const allNodes = JSONPath({ path: "$..*", json: jsonObject, resultType: "all" }) as JsonPathNode[];
    return allNodes
      .filter((node) => typeof node.value === "string")
      .map((node) => ({ value: node.value as string, write: (v) => (node.parent[node.parentProperty] = v) }));
  };

  const collectAllKeys = (holder: { v: JsonValue }): CollectedNode[] => {
    if (typeof holder.v === "string") {
      const rootText = holder.v;
      return [{ value: rootText, write: (val) => (holder.v = val) }];
    }
    return collectStringLeaves(holder.v);
  };

  const collectNodeKeys = (jsonObject: JsonValue, jsonPath: string): CollectedNode[] => {
    const paths = splitTopLevelCommas(jsonPath)
      .map((p) => p.trim())
      .filter(Boolean);
    const pathNodes = paths.flatMap((raw) => {
      const matches = queryJsonNodePath(raw, jsonObject);
      if (!matches) throw new Error(`${tSharedJson("invalidPathKey")}: ${raw}`);
      return matches;
    });

    if (pathNodes.length === 0) {
      throw new Error(`${tSharedJson("invalidPathKey")}: ${jsonPath}`);
    }

    const leaves: JsonPathNode[] = [];
    for (const node of pathNodes) {
      if (typeof node.value === "string") {
        leaves.push(node);
        continue;
      }
      if (typeof node.value !== "object" || node.value == null) continue;
      const descendants = JSONPath({ path: "$..*", json: node.value, resultType: "all" }) as JsonPathNode[];
      for (const descendant of descendants) leaves.push(descendant);
    }
    const seen = new WeakMap<object, Set<string>>();
    return leaves
      .filter((node) => {
        if (typeof node.value !== "string") return false;
        const properties = seen.get(node.parent) ?? new Set<string>();
        const property = String(node.parentProperty);
        if (properties.has(property)) return false;
        properties.add(property);
        seen.set(node.parent, properties);
        return true;
      })
      .map((node) => ({ value: node.value as string, write: (v) => (node.parent[node.parentProperty] = v) }));
  };

  const collectKeyMapping = (jsonObject: JsonValue): { nodes: CollectedNode[]; skipped: number } => {
    const mappings: KeyMapping[] = showSimpleInput
      ? Array.from(selectedKeys, (key, index) => ({ inputKey: key, outputKey: key, id: index + 1 }))
      : keyMappings;

    const nodesByKey = new Map<string, JsonPathNode[]>();
    const nodesForKey = (key: string) => {
      const cached = nodesByKey.get(key);
      if (cached) return cached;
      const matches = JSONPath({ path: `$..${key}`, json: jsonObject, resultType: "all" }) as JsonPathNode[];
      const nodes = filterObjectPropertyMatches(matches, key);
      nodesByKey.set(key, nodes);
      return nodes;
    };
    const validMappings: ValidMapping[] = [];
    const missingTargets = new Set<string>();

    for (const { id, inputKey, outputKey } of mappings) {
      if (!inputKey || !outputKey) {
        console.warn(`Skipping mapping with missing key: inputKey="${inputKey}", outputKey="${outputKey}"`);
        continue;
      }

      const inputNodes = nodesForKey(inputKey);
      const outputNodes = nodesForKey(outputKey);

      if (inputNodes.length === 0) {
        console.warn(`Input key not found, skipping: ${inputKey}`);
        continue;
      }
      const ancestor = pairingAncestors(inputKey, outputKey);
      const outputByParent = new Map(outputNodes.map((n) => [ancestor.output(n.path), n]));
      if (outputByParent.size !== outputNodes.length) {
        console.warn(`Ambiguous pairing (ancestor collision) for ${inputKey}:${outputKey}, skipping`);
        markRunHadFailures();
        message.warning({ content: tSharedJson("nodeCountMismatch"), key: "keymapping-ambiguous", duration: 10 });
        continue;
      }
      const pairedInputs: JsonPathNode[] = [];
      const pairedOutputs: JsonPathNode[] = [];
      for (const inNode of inputNodes) {
        if (typeof inNode.value !== "string") continue;
        const outNode = outputByParent.get(ancestor.input(inNode.path));
        if (outNode) {
          pairedInputs.push(inNode);
          pairedOutputs.push(outNode);
        } else {
          missingTargets.add(JSON.stringify([inNode.path, outputKey]));
        }
      }
      if (pairedInputs.length === 0) {
        console.warn(`No structurally-paired nodes for ${inputKey}:${outputKey}, skipping`);
        continue;
      }
      validMappings.push({ id, inputKey, outputKey, inputNodes: pairedInputs, outputNodes: pairedOutputs });
    }

    if (validMappings.length === 0 && missingTargets.size === 0) {
      console.warn("No valid key mappings found");
      throw new Error(tSharedJson("invalidPathKey"));
    }

    const nodes: CollectedNode[] = [];
    const writers = new Map<JsonPathNode["parent"], Map<JsonPathNode["parentProperty"], JsonPathNode>>();
    for (const { inputNodes, outputNodes } of validMappings) {
      for (const [index, node] of inputNodes.entries()) {
        const out = outputNodes[index];
        if (out.value !== null && typeof out.value !== "string") {
          throw new Error(`${tJson("mappingTargetType")} · ${node.path} → ${out.path}`);
        }
        let byProperty = writers.get(out.parent);
        if (!byProperty) {
          byProperty = new Map();
          writers.set(out.parent, byProperty);
        }
        const previous = byProperty.get(out.parentProperty);
        if (previous) {
          if (previous.parent === node.parent && previous.parentProperty === node.parentProperty) continue;
          throw new Error(`${tJson("mappingTargetConflict")} · ${previous.path}, ${node.path} → ${out.path}`);
        }
        byProperty.set(out.parentProperty, node);
        nodes.push({ value: node.value as string, write: (v) => (out.parent[out.parentProperty] = v) });
      }
    }
    return { nodes, skipped: missingTargets.size };
  };

  const collectSelectiveKey = (jsonObject: JsonValue): CollectedNode[] => {
    const inspection = inspectSelectiveJson(jsonObject, selectiveStartKey);
    if (!inspection.supported) throw new Error(selectiveStructureHint);
    if (inspection.startMissing) throw new Error(tJson("selectiveStartMissing", { key: selectiveStartKey }));
    if (selectiveField.trim() === "") {
      throw new Error(`${tTranslation("enter")} ${tJson("fieldToTranslate")}`);
    }

    const rootRecord = jsonObject as Record<string, Record<string, JsonValue>>;
    const keys = selectiveField
      .replace(/，/g, ",")
      .split(",")
      .filter((k) => k.trim() !== "");
    if (keys.length === 0) {
      throw new Error(`${tTranslation("enter")} ${tJson("fieldToTranslate")}`);
    }
    const mappings = keys.map((key) => ({ inputKey: key.trim(), outputKey: key.trim() }));

    const nodes: CollectedNode[] = [];
    for (const { inputKey, outputKey } of mappings) {
      if (!inputKey || !outputKey) {
        throw new Error(tJson("inputOutputKeyMissing"));
      }
      const objectKeys = Object.keys(rootRecord);
      const startIndex = selectiveStartKey ? objectKeys.indexOf(selectiveStartKey) : 0;
      const relevantKeys = startIndex === -1 ? objectKeys : objectKeys.slice(startIndex);
      const nodesToTranslate = relevantKeys
        .map((key) => ({
          key,
          value: isJsonObject(rootRecord[key]) ? rootRecord[key][inputKey] : undefined,
        }))
        .filter((node): node is { key: string; value: string } => typeof node.value === "string");

      if (nodesToTranslate.length === 0) {
        throw new Error(`${tSharedJson("invalidPathKey")}: ${inputKey}`);
      }

      for (const node of nodesToTranslate) {
        nodes.push({ value: node.value, write: (v) => (rootRecord[node.key][outputKey] = v) });
      }
    }
    return nodes;
  };

  const buildExportArtifact = (currentTargetLang: string | null = null): { content: string; fileName: string } => {
    const fileName = multipleFiles[0]?.name || "translated.json";
    const isCombined =
      currentTargetLang === "combined" || (currentTargetLang === null && translateMode === "i18nMode" && multiLanguageMode);
    if (isCombined) {
      return {
        content: editedByLang[SINGLE_EDIT_KEY] ?? combinedResult?.text ?? "",
        fileName: generateFileName(fileName, "i18n", "json", true),
      };
    }

    if (currentTargetLang && multiLanguageMode) {
      return {
        content: editedByLang[currentTargetLang] ?? translationResults[currentTargetLang]?.text ?? "",
        fileName: generateFileName(fileName, currentTargetLang, "json", true),
      };
    }
    return {
      content: editedByLang[SINGLE_EDIT_KEY] ?? activeResult?.text ?? "",
      fileName: generateFileName(fileName, targetLanguage, "json", multiLanguageMode),
    };
  };

  const handleExportFile = () => {
    const { content, fileName } = buildExportArtifact(activeResultLang);
    return exportFile(content, fileName, JSON_MIME);
  };

  const exportResolvedReview = (content: string) => {
    if (directExport) return exportFile(content, buildExportArtifact("combined").fileName, JSON_MIME);
  };

  const clearResults = () => {
    setPendingZip(null);
    setPendingReviewWrites([]);
    resetProgress();
    clearLiveLines();
    setTranslatedText("");
    setTranslationResults({});
    setEditedByLang({});
    setSelectedResultLang(null);
    clearFailures();
  };

  const performJson = async () => {
    if (!isScopedRetry()) {
      setTranslationResults({});
      setEditedByLang({});
      setPendingReviewWrites([]);
    }

    const allResults: Record<string, JsonTranslationResult> = {};
    let missingMappingTargets = 0;

    try {
      const originalJsonObject = parseJson(sourceText);
      if (originalJsonObject === null) {
        markRunHadFailures();
        return;
      }

      const { unsafe, rounded } = inspectJsonNumbers(sourceText);
      if (unsafe) {
        message.error(`${tJson("unsafeJsonNumber")} · ${unsafe}`);
        markRunHadFailures();
        return;
      }
      if (rounded) message.warning(`${tJson("roundedJsonNumber")} · ${rounded}`);
      const formattedSource = JSON.stringify(originalJsonObject, null, 2);
      setSourceText(formattedSource);
      const captureHistory = createTranslationHistoryRecorder("json", formattedSource);

      const targetLangs = getActiveTargetLangs();

      if (multiLanguageMode && targetLangs.length === 0) {
        message.error(tTranslation("noTargetLanguage"));
        markRunHadFailures();
        return;
      }

      const zipWanted =
        directExport && zipMultiLanguage && multiLanguageMode && translateMode !== "i18nMode" && targetLangs.length > 1;
      const estimatedZipBytes = zipWanted ? estimateZipBytes(sourceText, targetLangs.length, "json") : 0;
      const zipActive = zipWanted && estimatedZipBytes <= ZIP_MAX_ESTIMATED_BYTES;
      const zipEntries: PendingZip["entries"] = [];
      if (zipWanted && !zipActive) {
        message.warning(
          tTranslation("zipTooLarge", {
            size: Math.ceil(estimatedZipBytes / (1024 * 1024)),
            limit: Math.ceil(ZIP_MAX_ESTIMATED_BYTES / (1024 * 1024)),
          }),
          10,
        );
      }
      const flushZip = async (hasFailures: boolean) => {
        if (!zipActive || zipEntries.length === 0 || isDisposed()) return;
        const archive = {
          entries: zipEntries,
          sourceFileName: multipleFiles[0]?.name || "translated.json",
          isRetry: isScopedRetry(),
          hasFailures,
        };
        const written = await finalizeBatchZip({ ...archive, t, tTranslation, message });
        if (!written && !isDisposed()) setPendingZip(archive);
      };

      const collectSafely = (collect: () => CollectedNode[] | null): CollectedNode[] | null => {
        try {
          return collect();
        } catch (error: unknown) {
          message.error(describeError(error, tTranslation), 10);
          markRunHadFailures();
          return null;
        }
      };

      if (translateMode === "i18nMode" && multiLanguageMode) {
        const previous = isScopedRetry() ? combinedResult : undefined;
        const jsonObject: JsonValue = previous ? JSON.parse(previous.text) : originalJsonObject;
        const draft = previous ? editedByLang[SINGLE_EDIT_KEY] : undefined;
        const retryWrites = previous ? [...pendingReviewWrites] : [];
        const history = captureHistory();

        for (const currentTargetLang of targetLangs) {
          if (isCancelRequested()) break;
          clearLiveLines();
          try {
            const nodes = collectSafely(() => collectI18n(jsonObject, currentTargetLang, draft === undefined ? undefined : retryWrites));
            if (!nodes) return;
            await translateCollected(nodes, currentTargetLang, history.onTiming);
          } catch (error: unknown) {
            reportLangFailure(error, currentTargetLang);
          }
        }

        const resultText = JSON.stringify(jsonObject, null, 2);
        const result = {
          text: resultText,
          sourceText: previous?.sourceText ?? formattedSource,
          originalSourceText: previous?.originalSourceText ?? sourceText,
        };
        const writeback = draft === undefined
          ? undefined
          : applyI18nRetryWrites(draft, result.originalSourceText, i18nSourceField, retryWrites, targetLanguages);
        setTranslatedText(resultText);
        setTranslationResults((prev) => ({ ...prev, combined: result }));
        if (writeback) {
          setEditedByLang((prev) => ({ ...prev, [SINGLE_EDIT_KEY]: writeback.text }));
        }
        setPendingReviewWrites(writeback?.conflicts ?? []);
        const exportText = writeback?.text ?? resultText;
        history.enqueue(exportText);

        if (writeback?.conflicts.length) return false;
        if (directExport) {
          const written = await downloadFile(exportText, buildExportArtifact("combined").fileName, JSON_MIME);
          message.success(describeExport(t, written));
        }
      } else {
        for (const currentTargetLang of targetLangs) {
          if (isCancelRequested()) break;
          clearLiveLines();
          try {
            const root: { v: JsonValue } = { v: JSON.parse(JSON.stringify(originalJsonObject)) };

            const nodes = collectSafely(() => {
              if (translateMode === "allKeys") return collectAllKeys(root);
              if (translateMode === "nodeKeys") return collectNodeKeys(root.v, nodeKeysPath);
              if (translateMode === "keyMapping") {
                const { nodes, skipped } = collectKeyMapping(root.v);
                if (skipped > 0 && missingMappingTargets === 0) {
                  missingMappingTargets = skipped;
                  markRunHadFailures();
                }
                return nodes.length ? nodes : null;
              }
              if (translateMode === "selectiveKey") return collectSelectiveKey(root.v);
              return collectI18n(root.v, currentTargetLang);
            });
            if (!nodes) break;
            const history = captureHistory();
            await translateCollected(nodes, currentTargetLang, history.onTiming);

            const resultText = JSON.stringify(root.v, null, 2);
            allResults[currentTargetLang] = { text: resultText, sourceText: formattedSource };
            setEditedByLang((prev) => {
              const editKey = multiLanguageMode ? currentTargetLang : SINGLE_EDIT_KEY;
              if (!(editKey in prev)) return prev;
              const next = { ...prev };
              delete next[editKey];
              return next;
            });
            history.enqueue(resultText);

            if (directExport) {
              const fileName = multipleFiles[0]?.name || "translated.json";
              const downloadFileName = generateFileName(fileName, currentTargetLang, "json", multiLanguageMode);
              if (zipActive) {
                zipEntries.push({ language: currentTargetLang, name: downloadFileName, content: resultText });
              } else {
                const langLabel = sourceOptions.find((option) => option.value === currentTargetLang)?.label || currentTargetLang;
                const written = await downloadFile(resultText, downloadFileName, JSON_MIME);
                message.success(`${langLabel} ${describeExport(t, written)}`);
              }
            }
          } catch (error: unknown) {
            reportLangFailure(error, currentTargetLang);
          }
        }
      }

      setTranslationResults((prev) => ({ ...prev, ...allResults }));

      if (!multiLanguageMode && allResults[targetLanguage]) {
        setTranslatedText(allResults[targetLanguage].text);
      }

      await flushZip(isCancelRequested() || hadRunFailures());
    } catch (error: unknown) {
      console.error("Translation process error:", error);
      if (isCascadedAbort(error)) return;
      markRunHadFailures();
      if (isNetworkError(error)) {
        message.error(tTranslation("networkUnavailable"), 10);
      } else if (isAbortError(error)) {
        message.error(tTranslation("translationTimeout"), 10);
      } else {
        message.error(`${describeError(error, tTranslation)} ${tTranslation("translationError")}`, 10);
      }
    } finally {
      if (missingMappingTargets > 0 && !isDisposed()) {
        message.warning(tJson("mappingMissingTargets", { count: missingMappingTargets }), 10);
      }
    }
  };

  const handleTranslate = async () => {
    setPendingZip(null);
    let reviewWritebackComplete = true;
    const ok = await runTranslation(async () => {
      reviewWritebackComplete = (await performJson()) !== false;
    }, sourceText);
    if (ok && reviewWritebackComplete && !directExport) message.success(t("textProcessed"));
  };

  const retryTranslation = () => {
    if (activeResult?.sourceText !== sourceText) return handleTranslate();
    const draft = combinedResult && editedByLang[SINGLE_EDIT_KEY];
    if (draft !== undefined && !isValidJsonString(draft)) {
      message.error(tSharedJson("invalidJson"));
      return;
    }
    return runRetry(handleTranslate);
  };

  const retryReviewWriteback = () => {
    if (!combinedResult) return;
    const draft = editedByLang[SINGLE_EDIT_KEY];
    if (!isValidJsonString(draft)) {
      message.error(tSharedJson("invalidJson"));
      return;
    }
    const source = combinedResult.originalSourceText ?? combinedResult.sourceText;
    const writeback = applyI18nRetryWrites(draft, source, i18nSourceField, pendingReviewWrites, targetLanguages);
    setEditedByLang((prev) => ({ ...prev, [SINGLE_EDIT_KEY]: writeback.text }));
    setPendingReviewWrites(writeback.conflicts);
    if (writeback.conflicts.length === 0) return exportResolvedReview(writeback.text);
  };

  const retryZipExport = async () => {
    if (!pendingZip || isRetryingZip) return;

    setIsRetryingZip(true);
    try {
      const entries = pendingZip.entries.map(({ language, name, content }) => ({
        name,
        content: editedByLang[language] ?? translationResults[language]?.text ?? content,
      }));
      const written = await finalizeBatchZip({ ...pendingZip, entries, t, tTranslation, message });
      if (written && !isDisposed()) setPendingZip(null);
    } finally {
      setIsRetryingZip(false);
    }
  };

  const exportAllFiles = async () => {
    if (hasBatchResults) {
      const exportedFiles = [];
      const failedLabels: string[] = [];
      const languageCodes = combinedResult ? ["combined"] : availableResultLangs;

      if (zipMultiLanguage && translateMode !== "i18nMode" && languageCodes.length > 1) {
        const entries = languageCodes.map((code) => {
          const artifact = buildExportArtifact(code);
          return { name: artifact.fileName, content: artifact.content };
        });
        const bytes = zipEntriesBytes(entries);
        if (bytes <= ZIP_MAX_ESTIMATED_BYTES) {
          await finalizeBatchZip({
            entries,
            sourceFileName: multipleFiles[0]?.name || "translated.json",
            isRetry: false,
            hasFailures: hadRunFailures() || failedLangs.length > 0,
            t,
            tTranslation,
            message,
          });
          return;
        }
        message.warning(
          tTranslation("zipTooLarge", {
            size: Math.ceil(bytes / (1024 * 1024)),
            limit: Math.ceil(ZIP_MAX_ESTIMATED_BYTES / (1024 * 1024)),
          }),
          10,
        );
      }

      for (const langCode of languageCodes) {
        try {
          const artifact = buildExportArtifact(langCode);
          const written = await downloadFile(artifact.content, artifact.fileName, JSON_MIME);
          exportedFiles.push(written.fileName);
        } catch (error) {
          console.error(`${langCode} Export Failure:`, error);
          failedLabels.push(
            langCode === "combined" ? tJson("i18nMode") : sourceOptions.find((option) => option.value === langCode)?.label || langCode,
          );
        }
      }
      if (exportedFiles.length > 0) {
        message.success(`${t("exportedFile")}: ${exportedFiles.join(", ")}`, 10);
      }
      if (failedLabels.length > 0) {
        message.warning(tTranslation("partialExportFailed", { items: failedLabels.join(", ") }), 10);
      }
    } else {
      await handleExportFile();
    }
  };

  const handleFormatSource = () => {
    if (deferredSourceText !== sourceText || !sourceInspection?.canFormat) return;
    const parsed = parseJson(sourceText);
    if (parsed === null) return;
    const formatted = JSON.stringify(parsed, null, 2);
    if (formatted !== sourceText) {
      clearResults();
      setSourceText(formatted);
    }
  };

  const activeEditKey = activeResultLang ?? SINGLE_EDIT_KEY;
  const rawActiveResult = activeResult?.text ?? "";
  const comparedSourceText = activeResult?.sourceText ?? "";
  const activeResultText = editedByLang[activeEditKey] ?? rawActiveResult;
  const isActiveEdited = editedByLang[activeEditKey] !== undefined && editedByLang[activeEditKey] !== rawActiveResult;
  const isActiveJsonValid = !activeResultText || isValidJsonString(activeResultText);
  const canCopyNode = Boolean(activeResultText) && canStripJsonWrapper(activeResultText);

  const activeLangCode = activeResultLang ?? (multiLanguageMode ? targetLanguages[0] : targetLanguage);
  const activeResultDir: "ltr" | "rtl" = getLangDir(activeLangCode || "en");
  const activeLangLabel = activeResultLang
    ? sourceOptions.find((option) => option.value === activeResultLang)?.label || activeResultLang
    : undefined;

  const resultStats = useTextStats(activeResultText);
  const resultReadOnly = isTranslating || resultStats.isTooLong;
  const showFallbackExportAll = !showResults && hasBatchResults;
  const isRunActiveOrStopped = isTranslating || runCancelled || (progressPercent > 0 && progressPercent < 100);

  const handleEditRawResult = (editKey: string, nextValue: string) => {
    setEditedByLang((prev) => ({ ...prev, [editKey]: nextValue }));
  };

  const handleEditLeaf = (segments: JsonSegment[], nextValue: string) => {
    if (resultReadOnly) return;
    const updated = updateJsonAtSegments(activeResultText, segments, nextValue);
    if (updated === null) {
      message.error(tJson("pairsEditFailed"));
      return;
    }
    handleEditRawResult(activeEditKey, updated);
  };

  const resetActiveEdit = () => {
    if (activeEditKey === SINGLE_EDIT_KEY) setPendingReviewWrites([]);
    setEditedByLang((prev) => {
      if (!(activeEditKey in prev)) return prev;
      const next = { ...prev };
      delete next[activeEditKey];
      return next;
    });
    if (activeEditKey === SINGLE_EDIT_KEY && hasReviewConflicts && combinedResult) {
      return exportResolvedReview(combinedResult.text);
    }
  };

  const modeCards: {
    value: TranslateMode;
    icon: React.ReactNode;
    title: string;
    desc: string;
    full?: boolean;
  }[] = [
    { value: "allKeys", icon: <GlobalOutlined aria-hidden />, title: tJson("modeAllShort"), desc: tJson("modeAllDesc"), full: true },
    { value: "keyMapping", icon: <SwapOutlined aria-hidden />, title: tJson("modeFieldShort"), desc: tJson("modeFieldDesc") },
    { value: "nodeKeys", icon: <ApartmentOutlined aria-hidden />, title: tJson("modeNodeShort"), desc: tJson("modeNodeDesc") },
    { value: "i18nMode", icon: <MergeCellsOutlined aria-hidden />, title: tJson("modeI18nShort"), desc: tJson("modeI18nDesc") },
    { value: "selectiveKey", icon: <OrderedListOutlined aria-hidden />, title: tJson("modeSelectiveShort"), desc: tJson("modeSelectiveDesc") },
  ];

  const modeShortLabel = (mode: TranslateMode): string =>
    modeCards.find((card) => card.value === mode)?.title ?? tJson(mode);

  const viewOptions = [
    {
      label: (
        <Space size={4}>
          <CodeOutlined aria-hidden />
          <span>{tJson("viewSource")}</span>
        </Space>
      ),
      value: "source" as const,
    },
    {
      label: (
        <Space size={4}>
          <TableOutlined aria-hidden />
          <span>{tJson("viewPairs")}</span>
        </Space>
      ),
      value: "pairs" as const,
    },
    {
      label: (
        <Space size={4}>
          <ColumnWidthOutlined aria-hidden />
          <span>{tJson("viewCompare")}</span>
        </Space>
      ),
      value: "compare" as const,
    },
  ];

  return (
    <Spin spinning={isFileProcessing} description={t("pleaseWait")} size="large">
      <div className={styles.workspace}>
        <div className={styles.workbenchGrid}>
          {/* Left Column: Source Area, Live JSON Inspector & Run Dock */}
          <div className={styles.paneCol}>
            <UploadSourceCard
              upload={{
                ...upload,
                setSourceText: (value) => {
                  if (value !== sourceText && (pendingZip || (translateMode === "i18nMode" && multiLanguageMode))) clearResults();
                  setSourceText(value);
                },
              }}
              stats={sourceStats}
              fileTypes={uploadFileTypes}
              textDirection="ltr"
              locked={isLocked}
              onClear={clearResults}
              onSourceChange={clearResults}
              extraActions={
                !isLocked && deferredSourceText === sourceText && sourceInspection?.canFormat ? (
                  <Button
                    type="text"
                    size="small"
                    icon={<FormatPainterOutlined aria-hidden />}
                    onClick={handleFormatSource}>
                    {tSharedJson("formatJson")}
                  </Button>
                ) : undefined
              }>
              {sourceInspection && (
                <>
                  <div className={styles.inspectionBar}>
                    <div className={styles.inspectionMeta}>
                      <span
                        className={styles.formatBadge}
                        style={
                          sourceInspection.format === "invalid"
                            ? {
                                color: token.colorError,
                                borderColor: token.colorErrorBorder,
                                background: token.colorErrorBg,
                              }
                            : undefined
                        }>
                        {sourceInspection.format === "invalid" ? tSharedJson("inspectInvalid") : sourceInspection.format}
                      </span>

                      {sourceInspection.tooLargeForPreview && (
                        <Text type="secondary" role="status">{tJson("inspectPreviewLimit")}</Text>
                      )}
                      {sourceInspection.format !== "invalid" && (
                        <>
                          {sourceInspection.configStatus === "ready" &&
                          sourceInspection.matchedCount !== null &&
                          sourceInspection.totalStrings !== null ? (
                            sourceInspection.previewItems.length > 0 ? (
                              <button
                                type="button"
                                aria-expanded={scopePreviewOpen}
                                className={`${styles.inspectPill} ${styles.inspectPillButton} ${scopePreviewOpen ? styles.inspectPillActive : ""}`}
                                onClick={() => setScopePreviewOpen((prev) => !prev)}>
                                <span>
                                  {tJson("inspectMatched", {
                                    matched: sourceInspection.matchedCount,
                                    total: sourceInspection.totalStrings,
                                  })}
                                </span>
                                {scopePreviewOpen ? <UpOutlined aria-hidden /> : <DownOutlined aria-hidden />}
                              </button>
                            ) : (
                              <span className={styles.metaStat}>
                                {tJson("inspectMatched", {
                                  matched: sourceInspection.matchedCount,
                                  total: sourceInspection.totalStrings,
                                })}
                              </span>
                            )
                          ) : sourceInspection.configStatus === "emptySelection" ? (
                            <span className={styles.inspectPill}>{tJson("inspectSelectFields")}</span>
                          ) : (
                            <span
                              className={styles.inspectPill}
                              style={{ color: token.colorWarningText, borderColor: token.colorWarningBorder }}>
                              {tJson("inspectNoMatches")}
                            </span>
                          )}

                          {sourceInspection.placeholderCount > 0 && (
                            <span className={styles.inspectBadge}>
                              {tJson("inspectPlaceholders", { count: sourceInspection.placeholderCount })}
                            </span>
                          )}

                          {sourceInspection.numberWarning && (
                            <Tooltip title={sourceInspection.numberWarning.detail}>
                              <span
                                className={styles.inspectBadge}
                                style={{
                                  color: sourceInspection.numberWarning.kind === "unsafe" ? token.colorError : token.colorWarningText,
                                  borderColor:
                                    sourceInspection.numberWarning.kind === "unsafe"
                                      ? token.colorErrorBorder
                                      : token.colorWarningBorder,
                                }}>
                                {tJson(
                                  sourceInspection.numberWarning.kind === "unsafe"
                                    ? "inspectUnsafeNumber"
                                    : "inspectRoundedNumber",
                                )}
                              </span>
                            </Tooltip>
                          )}
                        </>
                      )}
                    </div>

                    {sourceInspection.suggestedMode && (
                      <Button
                        size="small"
                        type="link"
                        disabled={isLocked || undefined}
                        className={styles.inspectSuggestBtn}
                        onClick={() => {
                          setTranslateMode(sourceInspection.suggestedMode!);
                          clearResults();
                        }}>
                        {tJson("switchModeHint", { mode: modeShortLabel(sourceInspection.suggestedMode) })}
                      </Button>
                    )}
                  </div>

                  {scopePreviewOpen && sourceInspection.previewItems.length > 0 && (
                    <div className={styles.scopePreviewBox}>
                      <div className={styles.scopePreviewHead}>
                        <span>{tJson("scopePreviewTitle")}</span>
                        <span className="font-mono">{sourceInspection.matchedCount}</span>
                      </div>
                      <div className={styles.scopePreviewList}>
                        {sourceInspection.previewItems.map((item, idx) => (
                          <div key={`${item.path}-${idx}`} className={styles.scopePreviewRow}>
                            <span dir="ltr" className={styles.scopePreviewPath} title={item.path}>
                              {item.targetPath ? `${item.path} → ${item.targetPath}` : item.path}
                            </span>
                            <span dir="auto" className={styles.scopePreviewVal} title={item.value}>
                              {item.value}
                            </span>
                          </div>
                        ))}
                      </div>
                      {sourceInspection.matchedCount !== null &&
                        sourceInspection.matchedCount > sourceInspection.previewItems.length && (
                          <div className={styles.scopePreviewMore}>
                            {tJson("scopePreviewMore", {
                              count: sourceInspection.matchedCount - sourceInspection.previewItems.length,
                            })}
                          </div>
                        )}
                    </div>
                  )}
                </>
              )}
            </UploadSourceCard>

            {(pendingZip || !isRunActiveOrStopped) && (
              <div className={styles.actionFooter}>
                <Flex gap="small" wrap>
                  <Button
                    type="primary"
                    size="large"
                    block={!showFallbackExportAll}
                    onClick={handleTranslate}
                    loading={isTranslating}
                    disabled={isLocked || undefined}
                    icon={<GlobalOutlined spin={isTranslating} aria-hidden />}
                    className={showFallbackExportAll ? `flex-1 ${styles.translateBtn}` : styles.translateBtn}>
                    {multiLanguageMode ? `${tTranslation("translate")} | ${joinLanguageCount(tTranslation("totalLanguages"), targetLanguages.length || 0)}` : tTranslation("translate")}
                  </Button>

                  {showFallbackExportAll && (
                    <Button icon={<ExportOutlined aria-hidden />} onClick={exportAllFiles} size="large">
                      {tTranslation("exportAllFile")}
                    </Button>
                  )}
                </Flex>
              </div>
            )}

            {pendingZip ? (
              <Alert
                className="mt-3"
                type="error"
                showIcon
                title={tJson("zipExportPending")}
                action={
                  <Button
                    size="small"
                    onClick={retryZipExport}
                    loading={isRetryingZip}
                    disabled={isRetryingZip || undefined}
                    aria-label={tJson("retryZipExport")}>
                    {tJson("retryZipExport")}
                  </Button>
                }
              />
            ) : (
              <TranslationProgressStrip
                cancelled={runCancelled}
                isTranslating={isTranslating}
                percent={progressPercent}
                onCancel={requestCancel}
                onResume={handleTranslate}
                resumable={useCache}
                onDismiss={resetProgress}
                multiLanguageMode={multiLanguageMode}
                targetLanguageCount={targetLanguages.length}
                failed={hasReviewConflicts || failedCount > 0 || failedLangs.length > 0 || runHadFailures}
                lineFailures={!hasReviewConflicts && failedCount > 0}
                currentCount={progressInfo.current}
                totalCount={progressInfo.total}
                runContext={runContext}
                currentLangLabel={
                  runContext.targetLang && ((multiLanguageMode && targetLanguages.length > 1) || (runContext.targetCount ?? 0) > 1)
                    ? (sourceOptions.find((option) => option.value === runContext.targetLang)?.label ?? runContext.targetLang)
                    : undefined
                }>
                {isTranslating && <JsonLiveStream embedded store={liveLinesStore} processedCount={progressInfo.current} />}
              </TranslationProgressStrip>
            )}
          </div>

          {/* Right Column: Settings and Configuration */}
          <div className={styles.paneCol}>
            <Card
              title={t("configuration")}
              extra={
                <Space size={4}>
                  <TranslationSettingsExport disabled={isLocked} onExport={exportSettings} />
                  <Tooltip title={tTranslation("importSettingTooltip")}>
                    <Button
                      type="text"
                      icon={<ImportOutlined aria-hidden />}
                      size="small"
                      disabled={isLocked}
                      onClick={async () => {
                        await importSettings();
                      }}
                      aria-label={tTranslation("importSettingTooltip")}
                    />
                  </Tooltip>
                </Space>
              }>
              <Form layout="vertical" className="w-full !mb-3">
                <LanguageSelector
                  sourceLanguage={sourceLanguage}
                  targetLanguage={targetLanguage}
                  targetLanguages={targetLanguages}
                  multiLanguageMode={multiLanguageMode}
                  handleLanguageChange={handleLanguageChange}
                  handleSwapLanguages={handleSwapLanguages}
                  setTargetLanguages={setTargetLanguages}
                  setMultiLanguageMode={setMultiLanguageMode}
                  onOpenBatchMultiLang={() => setMultiLangModalOpen(true)}
                  translationMethod={translationMethod}
                  disabled={isLocked}
                />
              </Form>

              <ApiStatusBlock disabled={isLocked} />

              <div className={styles.optionSection}>
                <div className={styles.sectionHeaderRow}>
                  <div className={styles.sectionHeading}>
                    <FileTextOutlined aria-hidden />
                    <span>{tTranslation("translationMode")}</span>
                  </div>
                  {sourceInspection && sourceInspection.format !== "invalid" && sourceInspection.matchedCount !== null && (
                    <span className={styles.modeCountBadge}>{sourceInspection.matchedCount}</span>
                  )}
                </div>

                {/* Visual Mode Grid */}
                <div className={styles.modeGrid} role="radiogroup" aria-label={tTranslation("translationMode")}>
                  {modeCards.map((card) => {
                    const active = translateMode === card.value;
                    return (
                      <button
                        key={card.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={isLocked}
                        className={`${styles.modeCard} ${card.full ? styles.modeCardFull : ""} ${active ? styles.modeCardActive : ""}`}
                        onClick={() => {
                          if (card.value !== translateMode) {
                            setTranslateMode(card.value);
                            clearResults();
                          }
                        }}>
                        <span className={styles.modeCardIcon}>{card.icon}</span>
                        <span className={styles.modeCardBody}>
                          <span className={styles.modeCardTitle}>{card.title}</span>
                          <span className={styles.modeCardDesc}>{card.desc}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>

                <ConfigProvider componentDisabled={isLocked}>
                  <Form layout="vertical" className="w-full">
                    {translateMode === "allKeys" && (
                      <div className={styles.modeInnerBox}>
                        <div className={styles.modeNotice}>
                          <InfoCircleOutlined aria-hidden style={{ marginTop: 2, flexShrink: 0 }} />
                          <span>{tJson("allKeysNote")}</span>
                        </div>
                      </div>
                    )}

                    {translateMode === "keyMapping" && (
                      <div className={styles.modeInnerBox}>
                        <Tooltip title={tJson("keyMappingTooltip")} placement="top">
                          <div>
                            <Segmented
                              block
                              size="small"
                              disabled={isLocked}
                              value={showSimpleInput ? "original" : "mapping"}
                              onChange={(value) => setShowSimpleInput(value === "original")}
                              options={[
                                { label: tJson("toggleKeyOriginal"), value: "original" },
                                { label: tJson("toggleKeyMapping"), value: "mapping" },
                              ]}
                            />
                          </div>
                        </Tooltip>

                        {showSimpleInput ? (
                          <Form.Item label={tJson("keyToTranslate")} extra={tJson("keyToTranslateExtra")} className="!mb-0">
                            {quickPickKeys.length > 0 && (
                              <>
                                <div className={styles.quickPickHead}>
                                  <span className={styles.quickPickLabel}>
                                    <InfoCircleOutlined aria-hidden />
                                    <span>{tJson("quickPickKeys")}</span>
                                  </span>
                                  {quickPickKeys.length > 1 && (
                                    <span className={styles.quickPickActions}>
                                      <Button
                                        size="small"
                                        type="text"
                                        onClick={() => setSimpleInputKey(quickPickKeys.join(","))}>
                                        {tSharedJson("selectAllKeys")}
                                      </Button>
                                      {selectedKeys.size > 0 && (
                                        <Button size="small" type="text" onClick={() => setSimpleInputKey("")}>
                                          {tSharedJson("clearSelectedKeys")}
                                        </Button>
                                      )}
                                    </span>
                                  )}
                                </div>
                                {quickPickKeys.length > 12 && (
                                  <Input
                                    size="small"
                                    allowClear
                                    className="mb-2"
                                    value={quickPickFilter}
                                    onChange={(e) => setQuickPickFilter(e.target.value)}
                                    placeholder={tSharedJson("filterKeysPlaceholder")}
                                    aria-label={tSharedJson("filterKeysPlaceholder")}
                                  />
                                )}
                                <div style={{ maxHeight: 132, overflowY: "auto", overflowX: "hidden" }} className="mb-2">
                                  <Flex wrap="wrap" gap="small" align="center">
                                    {filteredQuickPickKeys.map((key) => {
                                      const alreadyPicked = selectedKeys.has(key);
                                      return (
                                        <Button
                                          key={key}
                                          size="small"
                                          type={alreadyPicked ? "primary" : "default"}
                                          aria-pressed={alreadyPicked}
                                          onClick={() => {
                                            const next = new Set(selectedKeys);
                                            if (alreadyPicked) next.delete(key);
                                            else next.add(key);
                                            setSimpleInputKey([...next].join(","));
                                          }}>
                                          {key}
                                        </Button>
                                      );
                                    })}
                                  </Flex>
                                </div>
                              </>
                            )}
                            <Input
                              value={simpleInputKey}
                              onChange={(e) => setSimpleInputKey(e.target.value)}
                              placeholder={`${t("example")}: nameEn,en,verseEn`}
                              aria-label={tJson("keyToTranslate")}
                            />
                          </Form.Item>
                        ) : (
                          <KeyMappingInput
                            keyMappings={keyMappings}
                            setKeyMappings={setKeyMappings}
                            suggestions={collectStringFieldNames(sourceText)}
                          />
                        )}
                      </div>
                    )}

                    {translateMode === "selectiveKey" && (
                      <div className={styles.modeInnerBox}>
                        <span className={styles.codePill}>
                          {`${t("example")}: {"item1": {"title": "Hello"}}`}
                        </span>
                        {selectiveSuggestions && !selectiveSuggestions.supported && (
                          <Text type="warning" role="status">
                            {selectiveStructureHint}
                          </Text>
                        )}
                        <Form.Item
                          label={tJson("startKey")}
                          htmlFor="json-selective-start"
                          extra={tJson("StartKeyExtra")}
                          validateStatus={selectiveSuggestions?.startMissing ? "warning" : undefined}
                          help={
                            selectiveSuggestions?.startMissing ? (
                              <span id="json-selective-start-hint">{tJson("selectiveStartMissing", { key: selectiveStartKey })}</span>
                            ) : undefined
                          }
                          className="!mb-1">
                          <JSONFieldInput
                            id="json-selective-start"
                            value={selectiveStartKey}
                            onChange={setSelectiveStartKey}
                            suggestions={selectiveSuggestions?.starts ?? []}
                            placeholder={`${t("example")}: fetchError`}
                            aria-label={tJson("startKey")}
                            aria-describedby={selectiveSuggestions?.startMissing ? "json-selective-start-hint" : undefined}
                          />
                        </Form.Item>
                        <Form.Item label={tJson("fieldToTranslate")} extra={tJson("fieldToTranslateExtra")} className="!mb-0">
                          <JSONFieldInput
                            value={selectiveField}
                            onChange={setSelectiveField}
                            suggestions={selectiveSuggestions?.fields ?? []}
                            multiple
                            placeholder={`${t("example")}: message`}
                            aria-label={tJson("fieldToTranslate")}
                          />
                        </Form.Item>
                      </div>
                    )}

                    {translateMode === "nodeKeys" && (
                      <div className={styles.modeInnerBox}>
                        {sourceInspection && sourceInspection.topLevelNodePaths.length > 0 && (
                          <div>
                            <div className={styles.quickPickHead}>
                              <span className={styles.quickPickLabel}>
                                <InfoCircleOutlined aria-hidden />
                                <span>{tJson("nodeQuickPick")}</span>
                              </span>
                            </div>
                            <Flex wrap="wrap" gap="small" align="center">
                              {sourceInspection.topLevelNodePaths.map((nodePath) => {
                                const active = selectedNodePaths.has(nodePath);
                                return (
                                  <Button
                                    key={nodePath}
                                    size="small"
                                    type={active ? "primary" : "default"}
                                    aria-pressed={active}
                                    onClick={() => {
                                      const next = new Set(selectedNodePaths);
                                      if (active) next.delete(nodePath);
                                      else next.add(nodePath);
                                      setNodeKeysPath([...next].join(","));
                                    }}>
                                    {nodePath}
                                  </Button>
                                );
                              })}
                            </Flex>
                          </div>
                        )}
                        <Form.Item
                          label={tJson("nodeToTranslate")}
                          extra={`${tJson("nodeToTranslateExtra")} ${tJson("multiValueHint")}`}
                          className="!mb-0">
                          <JSONFieldInput
                            value={nodeKeysPath}
                            onChange={setNodeKeysPath}
                            suggestions={nodeSuggestions}
                            multiple
                            placeholder={`${t("example")}: content,data.title`}
                            aria-label={tJson("nodeToTranslate")}
                          />
                        </Form.Item>
                      </div>
                    )}

                    {translateMode === "i18nMode" && (
                      <div className={styles.modeInnerBox}>
                        <div className={styles.inlineSettingRow}>
                          <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                            {tJson("i18nBaseField")}
                          </Text>
                          <Tag className="font-mono" style={{ margin: 0 }}>
                            {i18nSourceField}
                          </Tag>
                        </div>
                        <Text type="secondary" style={{ display: "block", fontSize: token.fontSizeSM }}>
                          {tJson("i18nModeExtra")}
                        </Text>
                        <span className={styles.codePill}>
                          {`${t("example")}: {"key": {"${i18nSourceField}": "text"}}`}
                        </span>
                      </div>
                    )}
                  </Form>
                </ConfigProvider>

                <div className={styles.subDivider}>
                  <div className={styles.inlineSettingRow}>
                    <Tooltip title={tJson("placeholderSyntaxTooltip")}>
                      <span className={styles.inlineSettingLabel}>
                        <span>{tJson("placeholderSyntax")}</span>
                        <InfoCircleOutlined aria-hidden style={{ fontSize: 12, color: token.colorTextTertiary }} />
                      </span>
                    </Tooltip>
                    <Select<JsonPlaceholderMode>
                      size="small"
                      aria-label={tJson("placeholderSyntax")}
                      value={activePlaceholderMode}
                      disabled={isLocked}
                      style={{ minWidth: 112 }}
                      onChange={(mode) => {
                        setPlaceholderMode(mode);
                        clearResults();
                      }}
                      options={[
                        { label: tLanguages("auto"), value: "auto" },
                        { label: "i18next", value: "i18next" },
                        { label: tJson("placeholderOff"), value: "off" },
                      ]}
                    />
                  </div>

                  {multiLanguageMode && translateMode !== "i18nMode" && (
                    <ToggleRow label={tTranslation("zipMultiLanguage")} tooltip={tTranslation("zipMultiLanguageTooltip")}>
                      <Switch
                        size="small"
                        checked={zipMultiLanguage}
                        onChange={setZipMultiLanguage}
                        disabled={isLocked}
                        aria-label={tTranslation("zipMultiLanguage")}
                      />
                    </ToggleRow>
                  )}
                </div>
              </div>

              <Collapse
                ghost
                size="small"
                className={styles.advancedCollapse}
                activeKey={advancedOpen ? ["advanced"] : []}
                onChange={(keys) => setAdvancedOpen(Array.isArray(keys) ? keys.includes("advanced") : keys === "advanced")}
                items={[
                  {
                    key: "advanced",
                    label: (
                      <Space>
                        <ControlOutlined aria-hidden />
                        <Text strong>{t("advancedSettings")}</Text>
                      </Space>
                    ),
                    children: (
                      <AdvancedTranslationSettings
                        disabled={isLocked}
                        customFileName={customFileName}
                        setCustomFileName={setCustomFileName}
                        removeChars={removeChars}
                        setRemoveChars={setRemoveChars}
                        retryCount={retryCount}
                        setRetryCount={setRetryCount}
                        requestTimeoutSec={requestTimeoutSec}
                        setRequestTimeoutSec={setRequestTimeoutSec}
                        useCache={useCache}
                        setUseCache={setUseCache}>
                        <Flex vertical gap="small">
                          <Flex component="label" className="cursor-pointer" justify="space-between" align="center">
                            <Tooltip title={t("directExportTooltip")}>
                              <Text>{t("directExport")}</Text>
                            </Tooltip>
                            <Switch size="small" checked={directExport} onChange={setDirectExport} aria-label={t("directExport")} />
                          </Flex>
                        </Flex>
                      </AdvancedTranslationSettings>
                    ),
                  },
                ]}
              />
            </Card>
          </div>
        </div>

        {/* Partial-failure panel: auto-retried once, still-failed lines kept originals */}
        <TranslateFailurePanel
          count={failedCount}
          lines={failedLines}
          failedLangs={failedLangs}
          reason={failedReason}
          disabled={isLocked}
          onRetry={retryTranslation}
        />

        {firstReviewConflict && (
          <Alert
            className="mt-3"
            type="warning"
            showIcon
            title={tJson("retryReviewConflict", { count: pendingReviewWrites.length })}
            description={<code dir="ltr" className="break-all">{formatSegmentsPath([...firstReviewConflict.path, firstReviewConflict.language])}</code>}
            action={
              <Button size="small" onClick={retryReviewWriteback} disabled={isLocked || undefined}>
                {tJson("retryReviewWriteback")}
              </Button>
            }
          />
        )}

        {/* Unified Bottom Output Workbench */}
        {hasVisibleResult && (
          <div className={styles.resultSection} ref={resultRef}>
            <section className={styles.outputCard}>
              <div className={styles.outputHeader}>
                <div className={styles.outputTitleGroup}>
                  <span aria-hidden className={styles.accentDot} />
                  <Segmented
                    size="small"
                    value={outputView}
                    onChange={(val) => setOutputView(val as OutputView)}
                    options={viewOptions}
                  />
                  {availableResultLangs.length > 0 && (
                    <Tag className="font-mono" style={{ margin: 0 }}>
                      {availableResultLangs.length}
                    </Tag>
                  )}
                  {isActiveEdited && (
                    <Tag color="processing" style={{ margin: 0 }}>
                      {tJson("editedBadge")}
                    </Tag>
                  )}
                  {outputView === "source" && !isActiveJsonValid && (
                    <Tag color="error" style={{ margin: 0 }}>
                      {tSharedJson("invalidJson")}
                    </Tag>
                  )}
                </div>

                <div className={styles.outputActions}>
                  {isActiveEdited && (
                    <Button size="small" icon={<UndoOutlined aria-hidden />} onClick={resetActiveEdit} disabled={isTranslating || undefined}>
                      {tJson("resetEdits")}
                    </Button>
                  )}
                  <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => copyToClipboard(activeResultText)}>
                    {t("copy")}
                  </Button>
                  <Button
                    size="small"
                    disabled={!canCopyNode}
                    icon={<CopyOutlined aria-hidden />}
                    onClick={() => copyToClipboard(stripJsonWrapper(activeResultText))}>
                    {tSharedJson("copyNode")}
                  </Button>
                  <Button
                    size="small"
                    type={!pendingZip && hasBatchResults ? "default" : "primary"}
                    icon={<DownloadOutlined aria-hidden />}
                    onClick={handleExportFile}>
                    {t("exportFile")}
                  </Button>
                  {!pendingZip && hasBatchResults && (
                    <Button type="primary" size="small" icon={<ExportOutlined aria-hidden />} onClick={exportAllFiles}>
                      {tTranslation("exportAllFile")}
                    </Button>
                  )}
                </div>
              </div>

              {availableResultLangs.length > 0 && activeResultLang && (
                <div className={styles.langTabStrip} role="group" aria-label={tTranslation("targetLanguage")}>
                  {availableResultLangs.map((langCode) => {
                    const langLabel = sourceOptions.find((option) => option.value === langCode)?.label || langCode;
                    const isActive = langCode === activeResultLang;
                    const isLangEdited =
                      editedByLang[langCode] !== undefined && editedByLang[langCode] !== translationResults[langCode]?.text;
                    return (
                      <button
                        type="button"
                        key={langCode}
                        className={`${styles.langTab} ${isActive ? styles.langTabActive : ""}`}
                        aria-pressed={isActive}
                        onClick={() => setSelectedResultLang(langCode)}>
                        <span>{langLabel}</span>
                        {isLangEdited && <span aria-label={tJson("editedBadge")}>•</span>}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className={styles.outputBody}>
                {outputView === "source" && (
                  <>
                    {availableResultLangs.length > 0 && activeResultLang ? (
                      availableResultLangs.map((langCode) => {
                        const langLabel = sourceOptions.find((option) => option.value === langCode)?.label || langCode;
                        const langText = editedByLang[langCode] ?? translationResults[langCode]?.text ?? "";
                        return (
                          <div key={langCode} style={{ display: langCode === activeResultLang ? undefined : "none" }}>
                            <TextArea
                              value={langCode === activeResultLang && resultStats.isTooLong ? resultStats.displayText : langText}
                              onChange={(e) => {
                                if (resultReadOnly) return;
                                handleEditRawResult(langCode, e.target.value);
                              }}
                              rows={12}
                              dir="ltr"
                              readOnly={langCode === activeResultLang && resultReadOnly}
                              aria-label={`${tTranslation("translationResult")} - ${langLabel}`}
                              className={styles.rawTextarea}
                            />
                          </div>
                        );
                      })
                    ) : (
                      <TextArea
                        value={resultStats.isTooLong ? resultStats.displayText : activeResultText}
                        onChange={(e) => {
                          if (resultReadOnly) return;
                          handleEditRawResult(SINGLE_EDIT_KEY, e.target.value);
                        }}
                        rows={12}
                        dir="ltr"
                        readOnly={resultReadOnly}
                        aria-label={tTranslation("translationResult")}
                        className={styles.rawTextarea}
                      />
                    )}
                    <StatsFooter charCount={resultStats.charCount} lineCount={resultStats.lineCount} isReadOnly={resultStats.isTooLong} />
                  </>
                )}

                {outputView === "pairs" && (
                  <>
                    <JsonPairsReview
                      sourceText={comparedSourceText}
                      translatedText={activeResultText}
                      targetDir={activeResultDir}
                      i18nSourceField={translateMode === "i18nMode" ? i18nSourceField : undefined}
                      readOnly={resultReadOnly}
                      onEditLeaf={handleEditLeaf}
                    />
                    <StatsFooter charCount={resultStats.charCount} lineCount={resultStats.lineCount} isReadOnly={resultStats.isTooLong} />
                  </>
                )}

                {outputView === "compare" && (
                  <>
                    <JsonSideBySideCompare
                      sourceText={comparedSourceText}
                      translatedText={activeResultText}
                      targetDir={activeResultDir}
                      langLabel={activeLangLabel}
                    />
                    <StatsFooter charCount={resultStats.charCount} lineCount={resultStats.lineCount} isReadOnly={resultStats.isTooLong} />
                  </>
                )}
              </div>
            </section>
          </div>
        )}
      </div>

      {multiLangModalOpen && (
        <MultiLanguageSettingsModal
          open={multiLangModalOpen}
          onClose={() => setMultiLangModalOpen(false)}
          targetLanguages={targetLanguages}
          setTargetLanguages={setTargetLanguages}
          setMultiLanguageMode={setMultiLanguageMode}
          sourceLanguage={sourceLanguage}
        />
      )}
    </Spin>
  );
};

export default JSONTranslator;
