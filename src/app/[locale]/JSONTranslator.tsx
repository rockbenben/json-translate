"use client";

import React, { useDeferredValue, useMemo, useRef, useState } from "react";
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
import { collectJsonStringLeaves } from "@/app/lib/translation/formats/jsonStringLeaves";
import { useTranslations } from "next-intl";
import { getLangDir } from "rtl-detect";
import TranslationSettingsExport from "@/app/components/TranslationSettingsExport";
import type { JsonValue, KeyMapping } from "@/app/types";
import { useCopyToClipboard } from "@/app/hooks/useCopyToClipboard";
import { useParseJson } from "@/app/hooks/useParseJson";
import useFileUpload from "@/app/hooks/useFileUpload";
import { useLocalStorage } from "@/app/hooks/useLocalStorage";
import { useTextStats } from "@/app/hooks/useTextStats";
import { useExportFilename } from "@/app/hooks/useExportFilename";
import { useRevealResult } from "@/app/hooks/useRevealResult";
import {
  applyRemoveCharsToLines,
  describeError,
  getFileTypePresetConfig,
  isAbortError,
  isCascadedAbort,
  isNetworkError,
  joinLanguageCount,
} from "@/app/utils";
import KeyMappingInput from "@/app/components/KeyMappingInput";
import JSONFieldInput from "@/app/components/JSONFieldInput";
import { collectJsonPaths, collectStringFieldNames, isJsonObject, preprocessJson, stripJsonWrapper } from "@/app/utils/jsonUtils";
import { splitTopLevelCommas } from "@/app/utils/jsonPathUtils";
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
import { TranslationExportOptions, useExportOptions } from "@/app/components/TranslationExportOptions";
import TranslationRunProgress from "@/app/components/TranslationRunProgress";
import AdvancedTranslationSettings from "@/app/components/AdvancedTranslationSettings";
import TranslateFailurePanel from "@/app/components/TranslateFailurePanel";
import UploadSourceCard from "@/app/components/UploadSourceCard";
import TranslationResultExport, { RetryFailedExports, useTranslationExport } from "@/app/components/TranslationResultExport";
import { activeFieldMappings, resolveFieldMappings, simpleMappingKeys } from "./jsonFieldMapping";
import { JsonPairsReview, JsonSideBySideCompare } from "./JsonResultPanels";
import {
  applyI18nRetryWrites,
  formatSegmentsPath,
  inspectJsonSource,
  selectNodeStrings,
  mergeReviewedJson,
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
type JsonTranslationResult = { generated?: (I18nRetryWrite & { keepDraft?: boolean })[]; text: string; sourceText: string; originalSourceText?: string; completedLines?: (string | undefined)[]; scope?: string };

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

  const { message } = App.useApp();
  const { token } = theme.useToken();
  const upload = useFileUpload("json-translate");
  const { isFileProcessing, multipleFiles, sourceText, setSourceText, uploadMode, readFile } = upload;
  const batch = uploadMode === "multiple";
  const mergedByFile = useRef(new WeakMap<File, { text: string; languages: Set<string> }>());
  const {
    exportSettings,
    importSettings,
    translationMethod,
    getSelectedConfig,
    sourceLanguage,
    targetLanguage,
    targetLanguages,
    setTargetLanguages: updateTargetLanguages,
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
    isCancelRequested,
    isRunActiveOrStopped,
    resetProgress,
    clearLiveLines,
    recordLiveLine,
    retryCount,
    setRetryCount,
    requestTimeoutSec,
    setRequestTimeoutSec,
    runTranslation,
    runBatchTranslation,
    getActiveBatchFile,
    saveBatchFiles,
    continueAsBatch,
    getBatchSource,
    lockedBatchTemplate,
    isCarriedFile,
    onBatchChange,
    noteFileFailure,
    reportLangFailure,
    languageConfigVersion,
    preserveTargetResults,
  } = useTranslationContext();
  const translationModel = translationMethod === "qwenMt" ? getSelectedConfig().model : undefined;

  const [pendingReviewWrites, setPendingReviewWrites] = useState<I18nRetryWrite[]>([]);
  const { exporting, runExport, wasSaved, failedIds, clearFailed, saveFiles, saveCurrent } = useTranslationExport(isTranslating, sourceText);
  const isLocked = isTranslating || exporting;

  const [translationResults, setTranslationResults] = useState<Record<string, JsonTranslationResult>>({});
  const [editedByLang, setEditedByLang] = useState<Record<string, string>>({});
  const [selectedResultLang, setSelectedResultLang] = useState<string | null>(null);

  const [translateMode, setTranslateMode] = useLocalStorage<TranslateMode>("json-translate-mode", "allKeys");
  const options = useExportOptions("json-translate", multipleFiles.length, multiLanguageMode && translateMode !== "i18nMode" ? targetLanguages.length : 1, 1, uploadMode === "multiple");
  const { zipFor, zipPreferred } = options;
  const [outputView, setOutputView] = useLocalStorage<OutputView>("json-translate-outputView", "source");
  const [scopePreviewOpen, setScopePreviewOpen] = useState(false);
  const [quickPickFilter, setQuickPickFilter] = useState("");

  // The batch stays open while a save is pending, even when every translation succeeded.
  React.useEffect(() => {
    if (lockedBatchTemplate === undefined) mergedByFile.current = new WeakMap();
  }, [lockedBatchTemplate]);

  const setTargetLanguages = (next: string[]) => {
    if (batch && translateMode === "i18nMode" && multiLanguageMode) {
      const removed = targetLanguages.filter((lang) => !next.includes(lang));
      for (const file of multipleFiles) {
        const prior = mergedByFile.current.get(file);
        for (const lang of removed) prior?.languages.delete(lang);
      }
    }
    updateTargetLanguages(next, batch ? multipleFiles : undefined, activeResult?.sourceText === sourceText);
  };

  const i18nSourceField = sourceLanguage === "auto" ? "en" : sourceLanguage;
  const [seenConfig, setSeenConfig] = useState({ sourceLanguage, targetLanguages, version: languageConfigVersion });
  const sourceLanguageChanged = seenConfig.sourceLanguage !== sourceLanguage;
  if (sourceLanguageChanged || seenConfig.version !== languageConfigVersion) {
    setSeenConfig({ sourceLanguage, targetLanguages, version: languageConfigVersion });
    clearFailed();
    const combined = translationResults.combined;
    const removed = combined?.generated?.filter(({ language }) => !targetLanguages.includes(language)) ?? [];
    const keepMerged = multiLanguageMode && translateMode === "i18nMode" && !sourceLanguageChanged
      && (preserveTargetResults || (batch && onBatchChange) || seenConfig.targetLanguages.some((lang) => !targetLanguages.includes(lang)));
    if (keepMerged && combined && removed.length) {
      const source = combined.originalSourceText ?? combined.sourceText;
      const languages = [...targetLanguages, ...seenConfig.targetLanguages];
      const text = applyI18nRetryWrites(combined.text, source, i18nSourceField, removed, languages, { undo: "machine" }).text;
      const generated = combined.generated?.filter(({ language }) => targetLanguages.includes(language));
      setTranslationResults({ combined: { ...combined, text, generated } });
      const draft = editedByLang[SINGLE_EDIT_KEY];
      if (draft !== undefined && isValidJsonString(draft)) {
        const generatedInDraft = removed.filter((write) => !write.keepDraft);
        const reviewed = applyI18nRetryWrites(draft, source, i18nSourceField, generatedInDraft, languages, { undo: "draft" });
        setEditedByLang({ [SINGLE_EDIT_KEY]: reviewed.text });
      }
      setPendingReviewWrites((writes) => writes.filter(({ language }) => targetLanguages.includes(language)));
    }
    if (!keepMerged) setPendingReviewWrites([]);
    if (sourceLanguageChanged || (translateMode === "i18nMode" && !keepMerged)) {
      setTranslationResults({});
      setEditedByLang({});
      setSelectedResultLang(null);
    } else if (!keepMerged) {
      const allowed = new Set(multiLanguageMode ? targetLanguages : [targetLanguage, SINGLE_EDIT_KEY]);
      setTranslationResults((prev) => Object.fromEntries(Object.entries(prev).filter(([lang]) => allowed.has(lang))));
      setEditedByLang((prev) => Object.fromEntries(Object.entries(prev).filter(([lang]) => allowed.has(lang))));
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
  const { customFileName, setCustomFileName, generateFileName } = useExportFilename("json-translate", getBatchSource);

  const deferredSourceText = useDeferredValue(sourceText);
  const sourceStats = useTextStats(sourceText);
  const firstReviewConflict = pendingReviewWrites[0];
  const hasReviewConflicts = pendingReviewWrites.length > 0;
  const availableResultLangs = useMemo(
    () => (multiLanguageMode && translateMode !== "i18nMode" ? targetLanguages.filter((code) => Boolean(translationResults[code])) : []),
    [multiLanguageMode, translateMode, targetLanguages, translationResults],
  );
  const activeResultLang =
    selectedResultLang && availableResultLangs.includes(selectedResultLang) ? selectedResultLang : (availableResultLangs[0] ?? null);
  const combinedResult = multiLanguageMode && translateMode === "i18nMode" ? translationResults.combined : undefined;
  const activeResult = activeResultLang ? translationResults[activeResultLang]
    : multiLanguageMode ? combinedResult : translatedText ? translationResults[targetLanguage] : undefined;
  const hasVisibleResult = Boolean(activeResult);
  // 有失败时不自动滚到结果：失败面板在结果上方，滚过去会把「哪几行失败 / 重试」
  // 挤出视野，让一次部分失败看起来像全成功。
  // 取消后保留进度条作为续跑凭据，不把用户带到可能存在的半成品结果上。
  const resultRef = useRevealResult(
    isTranslating,
    hasVisibleResult && !hasReviewConflicts && !(failedCount > 0 || failedLangs.length > 0 || runHadFailures) && !isCancelRequested(),
  );

  // removeChars must clean ONLY translated TEXT — never keys or JSON structure.
  const applyRemoveChars = (text: string): string => applyRemoveCharsToLines([text], removeChars)[0];

  // ─── 实时 JSON 探针与字段候选 ──────────────────────────────────────────
  const sourceInspection = useMemo(
    () =>
      batch ? null : inspectJsonSource({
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
      batch,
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
    () => simpleMappingKeys(simpleInputKey),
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
  type CollectedNode = { value: string; write: (v: string, newlyTranslated: boolean) => void };

  const translateCollected = async (
    nodes: CollectedNode[],
    currentTargetLang: string,
    file: { fileName: string; fileIndex: number; totalFiles: number },
    onTiming: (timing: TranslationTiming) => void,
    completedLines?: (string | undefined)[],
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
      file.fileIndex,
      file.totalFiles,
      undefined,
      {
        fileName: file.fileName,
        collectSoftFilled: softFilled,
        completedLines,
        valuePolicy,
        onTiming,
        onLineTranslated: batch ? undefined : recordLiveLine,
      },
      true,
    );
    lines.forEach((v, i) => {
      if (!softFilled.has(i)) nodes[i].write(v, completedLines?.[i] === undefined);
    });
    return softFilled.size ? lines.map((line, i) => softFilled.has(i) ? undefined : line) : undefined;
  };

  const collectI18n = (jsonObject: JsonValue, currentTargetLang: string, retryWrites?: I18nRetryWrite[], prior?: JsonValue): CollectedNode[] => {
    const sourceField = sourceLanguage === "auto" ? "en" : sourceLanguage;
    const nodes: CollectedNode[] = [];
    let sourceFieldFound = false;

    const processObject = (obj: JsonValue, path?: JsonSegment[], saved?: JsonValue) => {
      if (typeof obj !== "object" || obj === null) return;
      if (Array.isArray(obj)) {
        obj.forEach((child, index) => processObject(child, path && [...path, index], Array.isArray(saved) ? saved[index] : undefined));
        return;
      }

      const record = obj as Record<string, JsonValue>;
      const priorRecord = saved && isJsonObject(saved) ? saved : undefined;
      const sourceValue = record[sourceField];
      if (typeof sourceValue === "string") {
        sourceFieldFound = true;
        const translated = priorRecord?.[currentTargetLang];
        if (record[currentTargetLang] == null && typeof translated === "string") {
          record[currentTargetLang] = translated;
        } else if (record[currentTargetLang] == null) {
          nodes.push({
            value: sourceValue,
            write: (value, newlyTranslated) => {
              record[currentTargetLang] = value;
              if (path && newlyTranslated) retryWrites?.push({ path, source: sourceValue, language: currentTargetLang, value });
            },
          });
        }
      }
      for (const [key, value] of Object.entries(record)) {
        processObject(value, path && [...path, key], priorRecord?.[key]);
      }
    };

    processObject(jsonObject, retryWrites ? [] : undefined, prior);
    if (!sourceFieldFound) {
      throw new Error(
        `${tJson("i18nSourceFieldMissing", { field: sourceField })} ${t("example")}: \u2066{"key": {"${sourceField}": "text"}}\u2069`,
      );
    }
    return nodes;
  };

  const collectNodeKeys = (holder: { v: JsonValue }, jsonPath: string): CollectedNode[] => {
    const paths = splitTopLevelCommas(jsonPath).map((path) => path.trim()).filter(Boolean);
    const nodes = selectNodeStrings(holder, paths);
    if (!nodes) throw new Error(`${tSharedJson("invalidPathKey")}: ${jsonPath}`);
    return nodes.map((node) => ({ value: node.value as string, write: (value) => (node.parent[node.parentProperty] = value) }));
  };

  const collectKeyMapping = (jsonObject: JsonValue) => {
    const mappings = activeFieldMappings(showSimpleInput, simpleInputKey, keyMappings);
    const { pairs, missingCount, ambiguous, issue } = resolveFieldMappings(jsonObject, mappings);
    if (ambiguous) {
      message.warning({ content: tSharedJson("nodeCountMismatch"), key: "keymapping-ambiguous", duration: 10 });
    }
    if (issue) throw new Error(`${tJson(issue.kind)} · ${issue.detail}`);
    if (!pairs.length && !missingCount) throw new Error(tSharedJson("invalidPathKey"));
    const nodes = pairs.map(({ value, output }) => ({
      value,
      write: (translation: string) => { output.parent[output.parentProperty] = translation; },
    }));
    return { nodes, skipped: missingCount, ambiguous };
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

  const validateExports = (entries: { content: string; name: string }[]) => {
    const invalid = entries.filter(({ content }) => !isValidJsonString(content));
    if (!invalid.length) return true;
    message.error(tSharedJson("invalidJson") + " · " + invalid.map(({ name }) => name).join(", "), 10);
    return false;
  };

  const onAddToSingle = (file: File) => {
    const languages = Object.keys(translationResults).filter((lang) => translationResults[lang].sourceText === sourceText);
    if (!languages.length) {
      clearResults();
      return true;
    }
    const results = languages.map((lang) => {
      const { content, fileName } = buildExportArtifact(lang);
      return { lang, entries: [{ name: fileName, content, mimeType: JSON_MIME }] };
    });
    if (!validateExports(results.flatMap(({ entries }) => entries))) return false;
    if (combinedResult) mergedByFile.current.set(file, { text: combinedResult.text, languages: new Set(targetLanguages) });
    return continueAsBatch(file, sourceText, results.filter(({ lang }) => !translationResults[lang].completedLines), wasSaved, customFileName);
  };

  const handleExportFile = async () => {
    const { content, fileName } = buildExportArtifact(activeResultLang);
    if (!validateExports([{ content, name: fileName }])) return;
    await saveCurrent(activeResultLang, content, fileName, JSON_MIME);
  };

  const clearResults = () => {
    mergedByFile.current = new WeakMap();
    clearFailed();
    setPendingReviewWrites([]);
    resetProgress();
    clearLiveLines();
    setTranslatedText("");
    setTranslationResults({});
    setEditedByLang({});
    setSelectedResultLang(null);
    clearFailures();
  };

  const performJson = async (sourceText: string, fileName = multipleFiles[0]?.name || "translated.json", fileIndex = 0, totalFiles = 1) => {
    const file = { fileName, fileIndex, totalFiles };
    const batchFile = getActiveBatchFile();
    const targetLangs = getActiveTargetLangs();
    const fileMessage = (text: string) => batch ? `${fileName}: ${text}` : text;
    const failFile = () => batch ? noteFileFailure(fileName, targetLangs) : markRunHadFailures();
    if (!batch && !isScopedRetry()) {
      setTranslationResults({});
      setEditedByLang({});
      setPendingReviewWrites([]);
    }

    const allResults: Record<string, JsonTranslationResult> = {};
    let missingMappingTargets = 0;

    try {
      const originalJsonObject = parseJson(sourceText, batch ? fileName : undefined);
      if (originalJsonObject === null) {
        failFile();
        return;
      }

      const { unsafe, rounded } = inspectJsonNumbers(sourceText);
      if (unsafe) {
        message.error(fileMessage(`${tJson("unsafeJsonNumber")} · ${unsafe}`));
        failFile();
        return;
      }
      if (rounded) message.warning(fileMessage(`${tJson("roundedJsonNumber")} · ${rounded}`));
      const recordedSource = rounded ? sourceText : JSON.stringify(originalJsonObject, null, 2);
      if (!batch && !rounded) setSourceText(recordedSource);
      const captureHistory = createTranslationHistoryRecorder("json", recordedSource);

      if (multiLanguageMode && targetLangs.length === 0) {
        message.error(tTranslation("noTargetLanguage"));
        failFile();
        return;
      }

      const collectSafely = (collect: () => CollectedNode[] | null): CollectedNode[] | null => {
        try {
          return collect();
        } catch (error: unknown) {
          message.error(fileMessage(describeError(error, tTranslation)), 10);
          failFile();
          return null;
        }
      };

      if (translateMode === "i18nMode" && multiLanguageMode) {
        const previous = (!batch || isCarriedFile()) && isScopedRetry() ? combinedResult : undefined;
        const trackWrites = !batchFile || !!previous;
        const saved = batchFile ? mergedByFile.current.get(batchFile) : undefined;
        const priorText = saved?.text ?? previous?.text;
        // Rebuild from the source so only selected translations carry over.
        const prior: JsonValue | undefined = priorText ? JSON.parse(priorText) : undefined;
        const jsonObject = batchFile ? originalJsonObject : prior ?? originalJsonObject;
        const draft = previous ? editedByLang[SINGLE_EDIT_KEY] : undefined;
        const retryWrites: I18nRetryWrite[] = [];
        const history = captureHistory();

        for (const currentTargetLang of batchFile ? targetLanguages : targetLangs) {
          if (isCancelRequested()) break;
          clearLiveLines();
          try {
            const retained = saved?.languages.has(currentTargetLang) ? prior : undefined;
            const nodes = collectSafely(() => collectI18n(jsonObject, currentTargetLang, trackWrites ? retryWrites : undefined, retained));
            if (!nodes) return;
            await translateCollected(nodes, currentTargetLang, file, history.onTiming);
          } catch (error: unknown) {
            reportLangFailure(error, currentTargetLang, undefined, fileName);
          }
        }

        const resultText = JSON.stringify(jsonObject, null, 2);
        if (isDisposed()) return;
        const originalSourceText = previous?.originalSourceText ?? sourceText;
        const existing = new Set<I18nRetryWrite>();
        const writeback = draft === undefined ? undefined : applyI18nRetryWrites(
          draft, originalSourceText, i18nSourceField, [...pendingReviewWrites, ...retryWrites], targetLanguages, { existing },
        );
        if (writeback) {
          setEditedByLang((prev) => ({ ...prev, [SINGLE_EDIT_KEY]: writeback.text }));
          setPendingReviewWrites(writeback.conflicts);
        }
        const exportText = writeback?.text ?? resultText;
        if (trackWrites) {
          const generated = [...(previous?.generated ?? []), ...retryWrites.map((write) =>
            existing.has(write) ? { ...write, keepDraft: true } : write)];
          const combined = { text: resultText, sourceText: previous?.sourceText ?? recordedSource, originalSourceText, generated };
          setTranslationResults((prev) => ({ ...prev, combined }));
        }
        if (batchFile) {
          mergedByFile.current.set(batchFile, { text: resultText, languages: new Set(targetLanguages) });
          if (isCancelRequested()) return;
          if (writeback?.conflicts.length) message.warning(tTranslation("retryKeptEdits"));
          history.enqueue(exportText);
          await saveBatchFiles("combined", [{ name: generateFileName(fileName, "i18n", "json", true), content: exportText, mimeType: JSON_MIME }]);
          return;
        }
        setTranslatedText(resultText);
        history.enqueue(exportText);

        if (writeback?.conflicts.length) return false;
      } else {
        for (const currentTargetLang of targetLangs) {
          if (isCancelRequested()) break;
          clearLiveLines();
          try {
            const root: { v: JsonValue } = { v: JSON.parse(JSON.stringify(originalJsonObject)) };

            const scope = JSON.stringify([translateMode, nodeKeysPath, showSimpleInput, simpleInputKey, keyMappings, selectiveStartKey, selectiveField, sourceLanguage]);
            const previous = (!batch || isCarriedFile()) && isScopedRetry() ? translationResults[currentTargetLang] : undefined;
            const editKey = multiLanguageMode ? currentTargetLang : SINGLE_EDIT_KEY;
            const draft = previous ? editedByLang[editKey] : undefined;
            const retryWrites: I18nRetryWrite[] = [];
            const nodes = collectSafely(() => {
              if (translateMode === "allKeys") return collectJsonStringLeaves(root);
              if (translateMode === "nodeKeys") return collectNodeKeys(root, nodeKeysPath);
              if (translateMode === "keyMapping") {
                const { nodes, skipped, ambiguous } = collectKeyMapping(root.v);
                if (ambiguous || skipped > 0) {
                  missingMappingTargets = skipped;
                  failFile();
                }
                return nodes.length ? nodes : null;
              }
              if (translateMode === "selectiveKey") return collectSelectiveKey(root.v);
              return collectI18n(root.v, currentTargetLang, draft === undefined ? undefined : retryWrites);
            });
            if (!nodes) break;
            if (batch && !nodes.length && translateMode !== "i18nMode") {
              message.warning(fileMessage(tJson("inspectNoMatches")));
              failFile();
              break;
            }
            const history = captureHistory();
            const completedLines = await translateCollected(nodes, currentTargetLang, file, history.onTiming,
              previous?.scope === scope ? previous.completedLines : undefined);
            const machineText = JSON.stringify(root.v, null, 2);
            let resultText = machineText;
            if (previous && draft !== undefined) {
              if (translateMode === "i18nMode") {
                const merged = applyI18nRetryWrites(draft, recordedSource, i18nSourceField, retryWrites, [currentTargetLang]);
                resultText = merged.text;
                if (merged.conflicts.length) message.warning(tTranslation("retryKeptEdits"));
              } else {
                const merged = mergeReviewedJson(previous.text, machineText, draft);
                resultText = merged.text;
                if (merged.conflicts) message.warning(tTranslation("retryKeptEdits"));
              }
              setEditedByLang((prev) => ({ ...prev, [editKey]: resultText }));
            }
            if (!batch) allResults[currentTargetLang] = { text: machineText, sourceText: recordedSource, scope, completedLines };
            history.enqueue(resultText);

            if (batch) {
              if (isCancelRequested() || isDisposed()) break;
              const downloadFileName = generateFileName(fileName, currentTargetLang, "json", multiLanguageMode);
              await saveBatchFiles(currentTargetLang, [{ name: downloadFileName, content: resultText, mimeType: JSON_MIME }]);
            }
          } catch (error: unknown) {
            reportLangFailure(error, currentTargetLang, undefined, fileName);
          }
        }
      }

      if (batch) return;
      setTranslationResults((prev) => ({ ...prev, ...allResults }));

      if (!multiLanguageMode && allResults[targetLanguage]) {
        setTranslatedText(allResults[targetLanguage].text);
      }
    } catch (error: unknown) {
      console.error("Translation process error:", error);
      if (isCascadedAbort(error)) return;
      failFile();
      if (isNetworkError(error)) {
        message.error(tTranslation("networkUnavailable"), 10);
      } else if (isAbortError(error)) {
        message.error(tTranslation("translationTimeout"), 10);
      } else {
        message.error(`${describeError(error, tTranslation)} ${tTranslation("translationError")}`, 10);
      }
    } finally {
      if (missingMappingTargets > 0 && !isDisposed()) {
        message.warning(fileMessage(tJson("mappingMissingTargets", { count: missingMappingTargets })), 10);
      }
    }
  };

  const handleTranslate = async () => {
    if (!isScopedRetry()) {
      clearFailed();
      mergedByFile.current = new WeakMap();
    }
    let reviewWritebackComplete = true;
    const translateFile = async (text: string, name?: string, index?: number, total?: number) => {
      reviewWritebackComplete = (await performJson(text, name, index, total)) !== false;
    };
    if (batch) {
      await runBatchTranslation(translateFile, multipleFiles, readFile, tTranslation("noFileUploaded"), zipPreferred, customFileName);
      return;
    }
    const ok = await runTranslation(translateFile, sourceText);
    if (ok && reviewWritebackComplete) message.success(t("textProcessed"));
  };

  const retryTranslation = () => {
    if (!batch && activeResult && activeResult.sourceText !== sourceText) return handleTranslate();
    if (!batch && Object.values(editedByLang).some((draft) => !isValidJsonString(draft))) {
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
  };

  const exportAllFiles = async (retry = false) => {
    const entries = availableResultLangs.filter((code) => !retry || failedIds.includes(code)).map((code) => {
      const { content, fileName } = buildExportArtifact(code);
      const label = sourceOptions.find((option) => option.value === code)?.label ?? code;
      return { id: code, content, name: fileName, label };
    });
    if (!validateExports(entries)) return;
    await saveFiles({
      entries, zip: zipFor(entries.length), warnOnZipSize: true,
      mimeType: JSON_MIME, sourceFileName: multipleFiles[0]?.name || "translated.json",
      hasFailures: hadRunFailures() || failedLangs.length > 0, t, tTranslation, message,
    });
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
  const isActiveJsonValid = !activeResult || isValidJsonString(activeResultText);
  const canCopyNode = Boolean(activeResultText) && canStripJsonWrapper(activeResultText);

  const activeLangCode = activeResultLang ?? (multiLanguageMode ? targetLanguages[0] : targetLanguage);
  const activeResultDir: "ltr" | "rtl" = getLangDir(activeLangCode || "en");
  const activeLangLabel = activeResultLang
    ? sourceOptions.find((option) => option.value === activeResultLang)?.label || activeResultLang
    : undefined;

  const resultStats = useTextStats(activeResultText);
  const resultReadOnly = isTranslating || resultStats.isTooLong;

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
                  if (value !== sourceText && translateMode === "i18nMode" && multiLanguageMode) clearResults();
                  setSourceText(value);
                },
              }}
              multiFile
              stats={sourceStats}
              fileTypes={uploadFileTypes}
              textDirection="ltr"
              locked={isLocked}
              onClear={clearResults}
              onSourceChange={clearResults} onBatchChange={onBatchChange} onAddToSingle={onAddToSingle}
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
                          {sourceInspection.mappingIssue ? (
                            <Text type="danger">
                              {tJson(sourceInspection.mappingIssue.kind)} · <bdi dir="ltr">{sourceInspection.mappingIssue.detail}</bdi>
                            </Text>
                          ) : sourceInspection.configStatus === "ready" &&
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

                          {sourceInspection.missingMappingTargets > 0 && (
                            <Text type="warning">{tJson("mappingMissingTargets", { count: sourceInspection.missingMappingTargets })}</Text>
                          )}
                          {sourceInspection.ambiguousMapping && <Text type="warning">{tSharedJson("nodeCountMismatch")}</Text>}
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

            {!isRunActiveOrStopped && (
              <div className={styles.actionFooter}>
                <Button
                  type="primary"
                  size="large"
                  block
                  onClick={handleTranslate}
                  loading={isTranslating}
                  disabled={isLocked}
                  icon={<GlobalOutlined spin={isTranslating} aria-hidden />}
                  className={styles.translateBtn}>
                  {multiLanguageMode ? `${tTranslation("translate")} | ${joinLanguageCount(tTranslation("totalLanguages"), targetLanguages.length || 0)}` : tTranslation("translate")}
                </Button>
              </div>
            )}

            <TranslationRunProgress
              tool="json-translate"
              batch={batch}
              languages={sourceOptions}
              onResume={retryTranslation}
              onRestart={handleTranslate}
              reviewConflicts={hasReviewConflicts}
              waitingLabel={tJson("liveWaiting")}
              noneSucceededLabel={tJson("liveNoneSucceeded")}
            />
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
                  translationModel={translationModel}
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

                  <TranslationExportOptions options={options} disabled={isLocked} />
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
                        lockedBatchTemplate={lockedBatchTemplate}
                        setCustomFileName={setCustomFileName}
                        removeChars={removeChars}
                        setRemoveChars={setRemoveChars}
                        retryCount={retryCount}
                        setRetryCount={setRetryCount}
                        requestTimeoutSec={requestTimeoutSec}
                        setRequestTimeoutSec={setRequestTimeoutSec}
                        useCache={useCache}
                        setUseCache={setUseCache}
                        singleFileMode={upload.singleFileMode}
                        setSingleFileMode={upload.setSingleFileMode}
                      />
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
        {!batch && hasVisibleResult && (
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
                  {failedIds.length > 0 && (
                    <RetryFailedExports disabled={isLocked} onRetry={() => runExport(() => exportAllFiles(true))} />
                  )}
                  <TranslationResultExport
                    count={availableResultLangs.length}
                    language={activeLangLabel}
                    zip={zipFor(availableResultLangs.length)}
                    disabled={isLocked}
                    exporting={exporting}
                    onCurrent={() => runExport(handleExportFile)}
                    onAll={() => runExport(() => exportAllFiles())}
                  />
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
          translationMethod={translationMethod}
          translationModel={translationModel}
        />
      )}
    </Spin>
  );
};

export default JSONTranslator;
