"use client";

import React, { useState, useMemo } from "react";
import { Alert, ConfigProvider, Button, Typography, Tooltip, Form, Input, Select, App, Card, Space, Spin, Flex, Switch, Collapse, Tag, theme } from "antd";
import { ExportOutlined, ImportOutlined, GlobalOutlined, FileTextOutlined, ControlOutlined, InfoCircleOutlined, CopyOutlined, DownloadOutlined } from "@ant-design/icons";
import dynamic from "next/dynamic";
import { JSONPath } from "jsonpath-plus";
import TranslationSettingsExport from "@/app/components/TranslationSettingsExport";
import { useTranslations } from "next-intl";
import type { JsonPathNode, JsonValue, KeyMapping, ValidMapping } from "@/app/types";
import { useCopyToClipboard } from "@/app/hooks/useCopyToClipboard";
import { useParseJson } from "@/app/hooks/useParseJson";
import useFileUpload from "@/app/hooks/useFileUpload";
import { useLocalStorage } from "@/app/hooks/useLocalStorage";
import { useTextStats } from "@/app/hooks/useTextStats";
import { useExportFilename } from "@/app/hooks/useExportFilename";
import { useRevealResult } from "@/app/hooks/useRevealResult";
import { estimateZipBytes, finalizeBatchZip, ZIP_MAX_ESTIMATED_BYTES, type ZipEntry, zipEntriesBytes } from "@/app/hooks/translation/batchZip";

import { downloadFile, describeError, describeExport, isAbortError, isCascadedAbort, isNetworkError, applyRemoveCharsToLines, getFileTypePresetConfig, joinLanguageCount } from "@/app/utils";
import KeyMappingInput from "@/app/components/KeyMappingInput";
import JSONFieldInput from "@/app/components/JSONFieldInput";
import { collectJsonPaths, collectStringFieldNames, preprocessJson, isJsonObject, stripJsonWrapper } from "@/app/utils/jsonUtils";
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
import styles from "../translateWorkbench.module.css";

const MultiLanguageSettingsModal = dynamic(() => import("@/app/components/MultiLanguageSettingsModal"), { ssr: false });

const { Text } = Typography;
const { TextArea } = Input;

const uploadFileTypes = getFileTypePresetConfig("jsonText");

// JSON 产物的 MIME —— 只有这一份。这不是装饰:ZIP 打包失败时产物会被逐个写出去,
// 那条路上只有条目自带的 mimeType 能说明「这个文件本来是 JSON」(文件名可以被
// 导出命名规则改成别的后缀,只剩文件名能猜的话,JSON 会被当成纯文本存下来)。
const JSON_MIME = "application/json;charset=utf-8";

type TranslateMode = "allKeys" | "nodeKeys" | "keyMapping" | "selectiveKey" | "i18nMode";

type PendingZip = Pick<Parameters<typeof finalizeBatchZip>[0], "entries" | "sourceFileName" | "isRetry" | "hasFailures">;

const JSONTranslator = () => {
  const tJson = useTranslations("JSON");
  const tLanguages = useTranslations("languages");
  const parseJson = useParseJson({ warnOnPrecisionLoss: false });
  const t = useTranslations("common");
  const { sourceOptions } = useLanguageOptions();
  const { copyToClipboard } = useCopyToClipboard();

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
    retryCount,
    setRetryCount,
    requestTimeoutSec,
    setRequestTimeoutSec,
    runTranslation,
    reportLangFailure,
    languageConfigVersion,
  } = useTranslationContext();

  const [pendingZip, setPendingZip] = useState<PendingZip | null>(null);
  const [isRetryingZip, setIsRetryingZip] = useState(false);
  useLockExportFolder(isTranslating || isRetryingZip);

  // 落盘 —— 与 chinese-conversion-directExport 对齐;本文件其余 8 个设置本来就全部落盘,
  // 只漏了这一个。
  const [directExport, setDirectExport] = useLocalStorage("json-translate-directExport", false);
  // 默认关：多语言默认仍逐文件落盘，ZIP 只给「一次上百个语种、浏览器会拦
  // 连续下载」的场景。i18nMode 的合并产物本来就只有一份，不受它影响。
  const [zipMultiLanguage, setZipMultiLanguage] = useLocalStorage<boolean>("json-translate-zipMultiLanguage", false);
  const [translationResults, setTranslationResults] = useState<Record<string, string>>({}); // Store results by language

  const [translateMode, setTranslateMode] = useLocalStorage<TranslateMode>("json-translate-mode", "allKeys"); // 翻译模式状态：'allKeys', 'nodeKeys', 'keyMapping', "selectiveKey", 'i18nMode'

  // i18n + 多语言的合并结果存在本地 translationResults，且含所有目标语种；
  // hook 只清 translatedText，不会碰它。语言/模式变化时若不清，移除一个语种后
  // 「导出所有文件」仍会把旧 combined（含已移除语种）导出去。其它模式的卡片是
  // 按语种独立、仍对应选中的语种，保持原行为。
  //
  // ⚠ 判据不在本页：hook 才知道语言配置【是否真的变了】(多语言弹层里什么都没
  // 改就点「应用」不算变 —— hook 的 setter 会直接 return)。本页自己比一次就是
  // 第二套判据,漂移出「没改也清」的坏结果:combined 被清空,「导出所有文件」
  // 的入口随之消失,而屏幕上还留着译文 —— 要拿回那个入口只能重跑整轮 N 语种
  // 翻译。跟着 hook 的版本号走,判据只此一处。
  //
  // 用「渲染期调整状态」而不是 effect:effect 里同步 setState 会多一次级联
  // 渲染(react-hooks/set-state-in-effect),这里每次语言变更本来就只多一次。
  const [seenConfigVersion, setSeenConfigVersion] = useState(languageConfigVersion);
  if (seenConfigVersion !== languageConfigVersion) {
    setSeenConfigVersion(languageConfigVersion);
    setPendingZip(null);
    if (translateMode === "i18nMode") setTranslationResults({});
  }
  const [placeholderMode, setPlaceholderMode] = useLocalStorage<JsonPlaceholderMode>("json-translate-placeholderMode", "auto");
  const activePlaceholderMode: JsonPlaceholderMode = placeholderMode === "i18next" || placeholderMode === "off" ? placeholderMode : "auto";
  const [nodeKeysPath, setNodeKeysPath] = useLocalStorage("json-translate-nodeKeysPath", ""); // 局部节点路径（nodeKeys mode）
  const [showSimpleInput, setShowSimpleInput] = useLocalStorage<boolean>("json-translate-showSimpleInput", true);
  const [simpleInputKey, setSimpleInputKey] = useLocalStorage<string>("json-translate-simpleInputKey", "");
  const [keyMappings, setKeyMappings] = useLocalStorage<KeyMapping[]>("json-translate-keyMappings", [{ inputKey: "", outputKey: "", id: 1 }]);

  const [selectiveStartKey, setSelectiveStartKey] = useLocalStorage("json-translate-selectiveStartKey", ""); // 开始翻译的键（selectiveKey mode）
  const [selectiveField, setSelectiveField] = useLocalStorage("json-translate-selectiveField", ""); // 待翻译字段（selectiveKey mode）
  const [advancedOpen, setAdvancedOpen] = useLocalStorage<boolean>("json-translate-advancedOpen", false);
  const [multiLangModalOpen, setMultiLangModalOpen] = useState(false);
  const [selectedResultLang, setSelectedResultLang] = useState<string | null>(null);
  const { customFileName, setCustomFileName, generateFileName } = useExportFilename("json-translate");

  const sourceStats = useTextStats(sourceText);
  const resultStats = useTextStats(translatedText);
  const showResults = !directExport || pendingZip !== null;
  const hasVisibleResult = showResults && Boolean(translatedText || (multiLanguageMode && Object.keys(translationResults).length > 0));
  // 有失败时不自动滚到结果：失败面板在结果上方，滚过去会把「哪几行失败 / 重试」
  // 挤出视野，让一次部分失败看起来像全成功。
  // 取消后保留进度条作为续跑凭据，不把用户带到可能存在的半成品结果上。
  const resultRef = useRevealResult(isTranslating, hasVisibleResult && !pendingZip && !(failedCount > 0 || failedLangs.length > 0 || runHadFailures) && !isCancelRequested());

  // removeChars must clean ONLY translated TEXT — never keys or JSON structure.
  // The old code applied it to the whole JSON.stringify output, so a removeChars
  // containing a structural char (`"`, `,`, `:`, `{`…) or a character that also
  // appears in keys destroyed the document — invalid/renamed-key JSON shipped
  // under a green success toast. Scoping it to each translation result matches
  // the MD (applyRemoveChars) and Subtitle (pre-restore line cleaning) tools.
  // 实现与字幕工具/CLI 共用同一份(textUtils.applyRemoveCharsToLines)。
  const applyRemoveChars = (text: string): string => applyRemoveCharsToLines([text], removeChars)[0];

  // ─── 键映射模式的字段快选 chips ────────────────────────────────────────
  // 诉求来自外部反馈:「只翻 verseEn/en,把 verse/ar/ref 原样留着」——能力早就
  // 在(收集器只收用户列出的键名),卡住的只是【手打字段名会 typo】。
  // chips 快选消掉这一步:点击切换字段的选择,不覆盖其它已选字段。
  //
  // 收集逻辑在 jsonUtils.collectStringFieldNames(三个判据写在那边),这里只做
  // memo 包装。⚠ 别再在这里内联一份遍历 —— 纯函数被单测直接打,内联版只能
  // 靠渲染整棵翻译壳的 jsdom 测试间接覆盖,那棵树的 mock 成本高且脆。
  const quickPickKeys = useMemo(() => translateMode === "keyMapping" && showSimpleInput ? collectStringFieldNames(sourceText) : [], [translateMode, showSimpleInput, sourceText]);
  const selectedKeys = useMemo(() => new Set(splitTopLevelCommas(simpleInputKey).map((key) => key.trim()).filter(Boolean)), [simpleInputKey]);
  const nodeSuggestions = useMemo(() => translateMode === "nodeKeys" ? collectJsonPaths(sourceText, { stringsOnly: true, includeContainers: true }) : [], [sourceText, translateMode]);
  const selectiveSuggestions = useMemo(() => {
    if (translateMode !== "selectiveKey" || !sourceText.trim()) return null;
    try {
      return inspectSelectiveJson(preprocessJson(sourceText), selectiveStartKey);
    } catch { return null; }
  }, [sourceText, translateMode, selectiveStartKey]);
  const selectiveStructureHint = tJson("selectiveStructureHint", { allMode: tJson("allKeys"), fieldMode: tJson("keyMapping"), nodeMode: tJson("nodeKeys") });


  // ─── 收集 → 一次引擎调用 → 回写 ────────────────────────────────────────────
  // 五个模式 = 五个【收集器】,不是五个翻译循环。模式差异全是格式知识(遍历哪些
  // 节点、写回哪个字段),编排(并发/节流/重试/429 冷却/缓存/进度/失败面板)只有
  // 引擎一份 —— 与 CLI 的 json handler 同构(收集 values+setters → ctx.translate
  // → 逐槽位回写）。⚠ 别在本文件加手写翻译循环：各写各的循环，节流参数(delayTime)
  // 必然在路径之间漂移 —— 同一个 provider，字幕/MD 有间隔而 JSON 满速打。
  type CollectedNode = { value: string; write: (v: string) => void };

  // 收集完成后的执行半段,五个模式共用。
  const translateCollected = async (nodes: CollectedNode[], currentTargetLang: string, onTiming: (timing: TranslationTiming) => void) => {
    if (nodes.length === 0) return;
    const softFilled = new Set<number>();
    // documentType=undefined + independent=true:JSON 值必须逐值往返,两条批
    // 处理路径都要压住。与 CLI json handler 逐位一致(cliFormat.ts 的
    // ctx.translate(values, undefined, …, { independent: true }),它的类型里
    // 压根没有第三种 documentType)。
    // ⚠ 别给这里传 documentType —— 上下文批会把 20 个值拼进一个 marker 请求,
    // 回显守卫会把「合法译成自身」的值判成回显而清空,一次编号错位丢一整批。
    const valuePolicy = jsonValuePolicy(applyRemoveChars, tJson("placeholderChanged"), activePlaceholderMode, tJson("invalidIcuSource"));
    const lines = await translateBatch(
      nodes.map((n) => n.value),
      translationMethod,
      currentTargetLang,
      0,
      1,
      undefined,
      { fileName: multipleFiles[0]?.name || "translated.json", collectSoftFilled: softFilled, valuePolicy, onTiming },
      true,
    );
    // 软填槽位【不写回】:引擎对失败行回填原文,但本工具的输出字段 ≠ 输入字段
    // (i18n 写 record[lang]、keyMapping 写 outputKey)——把原文写进目标字段,
    // i18n 的增量语义就失效了(字段已存在 → 重跑永远跳过失败节点)。跳过写回
    // 与旧行为逐位一致:失败节点保持原状,失败面板由引擎经 translateBatch 记录。
    lines.forEach((v, i) => {
      if (!softFilled.has(i)) nodes[i].write(v);
    });
  };

  const collectI18n = (jsonObject: JsonValue, currentTargetLang: string): CollectedNode[] => {
    // 使用选择的源语言作为 i18n 源字段
    const sourceField = sourceLanguage === "auto" ? "en" : sourceLanguage;
    const nodes: CollectedNode[] = [];
    let sourceFieldFound = false;

    const processObject = (obj: JsonValue) => {
      if (typeof obj !== "object" || obj === null) return;

      // 数组：遍历元素
      if (Array.isArray(obj)) {
        obj.forEach(processObject);
        return;
      }

      const record = obj as Record<string, JsonValue>;

      // 只收目标语言字段不存在的节点 —— 收集时判断与旧版任务内判断等价:
      // 语言循环是串行的,收集发生在上一语言全部写回之后。
      const sourceValue = record[sourceField];
      if (typeof sourceValue === "string") {
        sourceFieldFound = true;
        if (record[currentTargetLang] == null) {
          nodes.push({ value: sourceValue, write: (v) => (record[currentTargetLang] = v) });
        }
      }

      // 递归处理子对象
      Object.values(record).forEach((value) => processObject(value));
    };

    processObject(jsonObject);
    // 一个源字段都没找到时，原样返回 + 绿色完成会让“选错源语言 / JSON 不是
    // i18n 结构”看起来像成功。交给 collectSafely 报成一条配置错误。
    if (!sourceFieldFound) {
      // 报错发生在用户最需要答案的时刻：附上这个模式要求的形状（字面量，
      // 不新增翻译键）。最常见的误解是按语言分组（{"en":{...}}）也走 i18n 模式。
      // 用 LRI/PDI 把字面量钉成 LTR：这条走 message.error 的普通字符串，ar 的
      // RTL 段落会把花括号/引号重排 —— 而它正是卡住时唯一能看到的形状提示。
      throw new Error(`${tJson("i18nSourceFieldMissing", { field: sourceField })} ${t("example")}: \u2066{"key": {"${sourceField}": "text"}}\u2069`);
    }
    return nodes;
  };

  // 树内的字符串叶子(经父节点回写)。不含【根节点本身】—— JSONPath `$..*`
  // 只枚举后代,根不在其中,见 collectAllKeys。
  const collectStringLeaves = (jsonObject: JsonValue): CollectedNode[] => {
    const allNodes = JSONPath({ path: "$..*", json: jsonObject, resultType: "all" }) as JsonPathNode[];
    return allNodes.filter((node) => typeof node.value === "string").map((node) => ({ value: node.value as string, write: (v) => (node.parent[node.parentProperty] = v) }));
  };

  // 全局键值翻译:收下所有字符串叶子。
  // 取 holder 而不是裸值,只为一件事:根节点【本身】就是字符串叶子时
  // (`"Hello world"` 是合法 JSON,preprocessJson 照收),它没有父节点可回写。
  // 不单独收的话 `$..*` 一个节点都拿不到 → 整轮零翻译、原样写回、打绿色成功,
  // 与真正的成功【无法区分】。CLI 的 collectStrings 早就单独收了这一条
  // (cliFormat.ts:「根节点本身就是字符串叶子…单独收一下」),两边保持一致。
  const collectAllKeys = (holder: { v: JsonValue }): CollectedNode[] => {
    if (typeof holder.v === "string") {
      const rootText = holder.v;
      return [{ value: rootText, write: (t) => (holder.v = t) }];
    }
    return collectStringLeaves(holder.v);
  };

  // 指定节点的键值对翻译:路径圈定范围,范围内同 allKeys
  const collectNodeKeys = (jsonObject: JsonValue, jsonPath: string): CollectedNode[] => {
    // UI 的 multiValueHint/placeholder 承诺逗号分隔多路径("content,data.title")
    // —— 原样整串喂给 JSONPath 会被解析成畸形 union:只命中最后一个路径,
    // 其余静默丢弃且照常报成功。splitTopLevelCommas(@/app/utils)只按顶层
    // 逗号拆,方括号内的 bracket union 逗号保持原样。
    const paths = splitTopLevelCommas(jsonPath)
      .map((p) => p.trim())
      .filter(Boolean);
    const pathNodes = paths.flatMap((raw) => {
      const matches = queryJsonNodePath(raw, jsonObject);
      if (!matches) throw new Error(`${tJson("invalidPathKey")}: ${raw}`);
      return matches;
    });

    if (pathNodes.length === 0) {
      throw new Error(`${tJson("invalidPathKey")}: ${jsonPath}`);
    }

    const leaves: JsonPathNode[] = [];
    for (const node of pathNodes) {
      // 路径解析到字符串叶节点(工具自带示例 $.store.book[*].title 即是)——
      // 直接收叶子。旧逻辑静默跳过非对象节点,整次运行零翻译却报成功;更早
      // 的版本靠装箱借道 allKeys,收集器形态下 setter 天然指向叶子,箱子不用装。
      if (typeof node.value === "string") {
        leaves.push(node);
        continue;
      }
      if (typeof node.value !== "object" || node.value == null) continue;
      // 子树的根不会是字符串(上面那个分支已经把字符串叶子收走),用树内版本。
      const descendants = JSONPath({ path: "$..*", json: node.value, resultType: "all" }) as JsonPathNode[];
      // Append individually to stay within the call argument limit on large arrays.
      for (const descendant of descendants) leaves.push(descendant);
    }
    // Parent and child suggestions may overlap; translate each actual field only once.
    const seen = new WeakMap<object, Set<string>>();
    return leaves.filter((node) => {
      if (typeof node.value !== "string") return false;
      const properties = seen.get(node.parent) ?? new Set<string>();
      // Recursive and explicit paths can return the same array index as a number or a string.
      const property = String(node.parentProperty);
      if (properties.has(property)) return false;
      properties.add(property);
      seen.set(node.parent, properties);
      return true;
    }).map((node) => ({ value: node.value as string, write: (v) => (node.parent[node.parentProperty] = v) }));
  };

  // 只翻译选中的字段的映射翻译:配对校验后,inputKey 的值 → outputKey 的槽位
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
        continue; // 跳过无效的映射，而不是抛出错误
      }

      const inputNodes = nodesForKey(inputKey);
      const outputNodes = nodesForKey(outputKey);

      if (inputNodes.length === 0) {
        console.warn(`Input key not found, skipping: ${inputKey}`);
        continue; // 跳过不存在的输入键，而不是抛出错误
      }
      // 结构化配对:input/output 节点必须是【同一父记录】的兄弟键。两个独立
      // $..key 查询的遍历顺序互不对应,按数组下标配对在计数恰好相等时会把
      // 译文写进错误的对象(静默错位)。祖先路径剥【两 key 公共前缀后的
      // 差异后缀段】(pairingAncestors):只剥一段会让点分 key
      // ("en.title"→"ar.title")永不配对(整轮抛 invalidPathKey),按 key
      // 全段剥又会把 "items[*].en" 的通配段(记录身份)剥掉导致跨记录错配。
      const ancestor = pairingAncestors(inputKey, outputKey);
      const outputByParent = new Map(outputNodes.map((n) => [ancestor.output(n.path), n]));
      // 祖先坍缩(跨数组映射如 items[*].en → records[*].ar:公共前缀为空,
      // 记录身份段全被剥掉,所有 output 节点挤进同一个 Map 键):继续跑会让
      // N 条译文并发竞写同一槽位、其余记录永远收不到翻译 —— 整条映射跳过。
      if (outputByParent.size !== outputNodes.length) {
        console.warn(`Ambiguous pairing (ancestor collision) for ${inputKey}:${outputKey}, skipping`);
        // 整条映射被跳过却不上报 = 零翻译还弹绿色"完成"(transformer 同款守卫
        // 走的是 nodeCountMismatch warning)。翻失败 ref 压掉成功 toast,
        // shared key 防多语言循环叠 N 层。
        markRunHadFailures();
        message.warning({ content: tJson("nodeCountMismatch"), key: "keymapping-ambiguous", duration: 10 });
        continue;
      }
      const pairedInputs: JsonPathNode[] = [];
      const pairedOutputs: JsonPathNode[] = [];
      for (const inNode of inputNodes) {
        // 与 allKeys/selectiveKey/nodeEdit 同约定:只翻字符串值。数字/null/
        // 对象值 JSON.stringify 后送翻、再把返回的【字符串】原样覆写,会把
        // 123 变 "123"、对象值压扁成 JSON 文本 —— 类型与结构永久损坏。
        if (typeof inNode.value !== "string") continue;
        const outNode = outputByParent.get(ancestor.input(inNode.path));
        if (outNode) {
          pairedInputs.push(inNode);
          pairedOutputs.push(outNode);
        } else {
          // Count a repeated rule only once for the same source slot and target.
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
      throw new Error(tJson("invalidPathKey"));
    }

    // 收集所有有效映射:pairedInputs 已在上面过滤为纯字符串值(见"只翻字符串值"),
    // 与 pairedOutputs 按下标一一对应。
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

  // 扁平 json，单一键名，可选择起始翻译节点
  const collectSelectiveKey = (jsonObject: JsonValue): CollectedNode[] => {
    const inspection = inspectSelectiveJson(jsonObject, selectiveStartKey);
    if (!inspection.supported) throw new Error(selectiveStructureHint);
    if (inspection.startMissing) throw new Error(tJson("selectiveStartMissing", { key: selectiveStartKey }));
    if (selectiveField.trim() === "") {
      throw new Error(`${t("enter")} ${tJson("fieldToTranslate")}`);
    }

    const rootRecord = jsonObject as Record<string, Record<string, JsonValue>>;

    const keys = selectiveField
      .replace(/，/g, ",")
      .split(",")
      .filter((k) => k.trim() !== "");
    // 字段串只含逗号/空白(",")时 keys 为空,下方循环零次执行:零工作却报
    // 绿色成功 —— 与空字段同样按错误处理(兄弟模式 keyMapping/nodeKeys 均如此)。
    if (keys.length === 0) {
      throw new Error(`${t("enter")} ${tJson("fieldToTranslate")}`);
    }
    const mappings = keys.map((key) => ({ inputKey: key.trim(), outputKey: key.trim() }));

    const nodes: CollectedNode[] = [];
    for (const { inputKey, outputKey } of mappings) {
      if (!inputKey || !outputKey) {
        throw new Error(tJson("inputOutputKeyMissing"));
      }

      // Get all object keys
      const objectKeys = Object.keys(rootRecord);

      // Find start index if selectiveStartKey is provided
      const startIndex = selectiveStartKey ? objectKeys.indexOf(selectiveStartKey) : 0;
      // Get relevant keys (all keys if no start node, or keys from start index onwards)
      const relevantKeys = startIndex === -1 ? objectKeys : objectKeys.slice(startIndex);

      // Find all nodes that need translation。仅收字符串值:非字符串会被
      // String() 变成 "[object Object]"/"123" 送翻译,译回的垃圾字符串再覆盖
      // 原结构 —— 静默数据损坏。
      const nodesToTranslate = relevantKeys
        .map((key) => ({
          key: key,
          value: isJsonObject(rootRecord[key]) ? rootRecord[key][inputKey] : undefined,
        }))
        .filter((node): node is { key: string; value: string } => typeof node.value === "string");

      if (nodesToTranslate.length === 0) {
        throw new Error(`${tJson("invalidPathKey")}: ${inputKey}`);
      }

      // 多个 inputKey 的节点并进同一次引擎调用(旧版逐 key 串行分段 ——
      // 同一批请求,人为多了段间空档,没有语义差别)。
      for (const node of nodesToTranslate) {
        nodes.push({ value: node.value, write: (v) => (rootRecord[node.key][outputKey] = v) });
      }
    }
    return nodes;
  };

  // 产物内容与文件名只在这里组装一次：逐文件下载、ZIP 打包、Export All 都读它，
  // 免得三条路径各拼一次文件名后漂移。
  const buildExportArtifact = (currentTargetLang: string | null = null): { content: string; fileName: string } => {
    // 兜底名只用 translated.json：`.i18n` 段由 generateFileName 的
    // disambiguate 统一注入 —— 兜底名自己带一段的话会叠成
    // translated.i18n.i18n.json。
    const fileName = multipleFiles[0]?.name || "translated.json";

    // "combined" 是 i18n 模式合并产物的内部哨兵，不是语种码：直接当 lang
    // 拼进文件名会得到 translated.combined.json，把内部术语暴露给用户。
    // 合并产物用 `.i18n` 段标记（data.i18n.json）—— 与逐语种的 `.ja` 同一套
    // 点分规则。不带这个段的话，默认模板下它就叫 data.json，与源文件同名：
    // 导出到源文件所在目录时用户分不清哪份是译文，导出目录里还会让路成 (1)。
    //
    // ⚠ 三个入口里只有 Export All / 逐卡带 "combined"，结果卡自己的导出按钮
    // 不带参数 —— 无参路径不能落进下面的单语言分支，那会拿 targetLanguage 给
    // 一份【含全部语种】的文件命名（translated.zh.json），名字在撒谎。
    // 判据是「无参 + i18n 合并模式」，只在多语言下成立：i18n 单语言模式的
    // 产物确实只含一种语言，仍走单语言分支（data.json）。
    const isCombined = currentTargetLang === "combined" || (currentTargetLang === null && translateMode === "i18nMode" && multiLanguageMode);
    if (isCombined) {
      return { content: translationResults.combined ?? translatedText, fileName: generateFileName(fileName, "i18n", "json", true) };
    }

    if (currentTargetLang && multiLanguageMode) {
      return { content: translationResults[currentTargetLang], fileName: generateFileName(fileName, currentTargetLang, "json", true) };
    }
    // Export single language result - use generateFileName with targetLanguage
    return { content: translatedText, fileName: generateFileName(fileName, targetLanguage, "json", multiLanguageMode) };
  };

  const handleExportFile = async (currentTargetLang: string | null = null) => {
    const artifact = buildExportArtifact(currentTargetLang);
    // 回传【实际写入名】:导出目录下同名会让路成 `x (1).json`,聚合 toast 报的
    // 就是这个返回值,复述请求名会让用户去找不存在的文件
    return (await downloadFile(artifact.content, artifact.fileName, JSON_MIME)).fileName;
  };

  // 作废上一轮翻译产物:Clear All 与换/删上传文件时调用,使单语/多语言译文结果、
  // 失败面板回到"未翻译"初始态。与 runTranslation 开头的复位保持同一清单 ——
  // resetProgress 也在那份清单里:完成后常驻的 TranslationProgressStrip 只认自己的 ✕。
  const clearResults = () => {
    setPendingZip(null);
    resetProgress();
    setTranslatedText("");
    setTranslationResults({});
    setSelectedResultLang(null);
    clearFailures();
  };

  // 五个模式都是收集器 + 同一条 translateBatch;复位 / 校验 / 进度钉 / 术语表快照全在 hook 的
  // runTranslation 里(与字幕、Markdown 同一套)。这里只多复位一件本页私有的东西:
  // 常规跑清多语言结果;scoped 重试保留成功语言的结果 —— 本轮 allResults 在末尾 merge 进
  // translationResults,Export All 才不丢已成功的语言。
  const performJson = async () => {
    if (!isScopedRetry()) setTranslationResults({});

    // For storing results from all languages
    const allResults: Record<string, string> = {};
    let missingMappingTargets = 0;

    try {
      const originalJsonObject = parseJson(sourceText);
      if (originalJsonObject === null) {
        // parseJson 已经弹了错误/提示;不标记失败的话 runTranslation 会返回 true,
        // 紧跟着再弹一条绿色「处理完成」,与错误提示同屏自相矛盾。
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

      // 失败面板重试(runRetry)下只跑还需要处理的语言:本轮 allResults 在末尾
      // merge 进 translationResults,成功语言的 Export-All 条目/已下载文件都保
      // 留,directExport 也不再重复下载。合并模式从上次产物继续补齐缺失字段。
      const targetLangs = getActiveTargetLangs();

      if (multiLanguageMode && targetLangs.length === 0) {
        message.error(t("noTargetLanguage"));
        markRunHadFailures();
        return;
      }

      // ZIP 只影响「多语言 + 非 i18n 合并模式」的实际下载：i18nMode 只有一份
      // 合并产物；directExport 关闭时由 Export All 按真实内容判断体积。
      const zipWanted = directExport && zipMultiLanguage && multiLanguageMode && translateMode !== "i18nMode" && targetLangs.length > 1;
      const estimatedZipBytes = zipWanted ? estimateZipBytes(sourceText, targetLangs.length, "json") : 0;
      const zipActive = zipWanted && estimatedZipBytes <= ZIP_MAX_ESTIMATED_BYTES;
      const zipEntries: ZipEntry[] = [];
      if (zipWanted && !zipActive) {
        message.warning(
          t("zipTooLarge", {
            size: Math.ceil(estimatedZipBytes / (1024 * 1024)),
            limit: Math.ceil(ZIP_MAX_ESTIMATED_BYTES / (1024 * 1024)),
          }),
          10,
        );
      }
      // 早退（配置错误）也要把已完成的语种交出去：逐文件模式在那一瞬间已经下过
      // 成功的文件，ZIP 模式不能反而把整轮产物丢掉。
      const flushZip = async (hasFailures: boolean) => {
        if (!zipActive || zipEntries.length === 0 || isDisposed()) return;
        const archive = {
          entries: zipEntries,
          sourceFileName: multipleFiles[0]?.name || "translated.json",
          isRetry: isScopedRetry(),
          hasFailures,
        };
        const written = await finalizeBatchZip({ ...archive, t, message });
        // Keep the exact entries and filenames from this run for export-only retry.
        if (!written && !isDisposed()) setPendingZip(archive);
      };

      // 收集器抛的是【配置错误】(坏 JSONPath / 空映射 / 非法字段),不是某个
      // 目标语言翻挂了。把它交给 reportLangFailure 会冒出「某语言的所有批次
      // 都翻挂了」的失败面板 + 一个必然再失败的重试按钮;这里单独报错并中止，
      // 不伪造语言级失败。
      const collectSafely = (collect: () => CollectedNode[] | null): CollectedNode[] | null => {
        try {
          return collect();
        } catch (error: unknown) {
          message.error(describeError(error, t), 10);
          markRunHadFailures();
          return null;
        }
      };

      // 这里【不】手动推非零进度。引擎在真正开跑时自己会推(runTranslateLines
      // 的 `ctx.onProgress?.(0.5, …)`),而本地先推一脚会让末尾 `p > 0 ? 100 : p`
      // 的守卫永远为真 —— 那句守卫的全部意义就是"零请求的运行别钉 100%":
      // 坏 nodeKeysPath 让每个语言都在收集器里抛错、一个请求没发,照样钉成
      // 100% 的琥珀色 INCOMPLETE,声称有行保留了原文而失败面板是空的。
      // ⚠ 这一脚必须在语言循环【之外】：放在循环之内它恒真，而恒真就是 bug。
      // 字幕/Markdown 走 hook 的 runTranslation,那边本来就没有这一脚。
      if (translateMode === "i18nMode" && multiLanguageMode) {
        const previous = isScopedRetry() ? translationResults.combined : undefined;
        const jsonObject: JsonValue = previous ? JSON.parse(previous) : originalJsonObject;
        const history = captureHistory();

        // 逐语言隔离失败(与下方非 i18n 分支一致):此前一个语言抛错会把
        // 已完成语言的全部翻译一起丢弃 —— 现在失败语言记入面板,完成的
        // 语言照常落入合并结果。
        for (const currentTargetLang of targetLangs) {
          // 取消刹车:在飞请求已被 abort 掐断(translateBatch 的 controller),
          // 这里挡住的是【下一个语言】重新开跑。
          if (isCancelRequested()) break;
          try {
            const nodes = collectSafely(() => collectI18n(jsonObject, currentTargetLang));
            if (!nodes) return;
            await translateCollected(nodes, currentTargetLang, history.onTiming);
          } catch (error: unknown) {
            reportLangFailure(error, currentTargetLang);
          }
        }

        // removeChars is applied per-translation (applyRemoveChars at each
        // write-back), NOT to this serialized string — see applyRemoveChars.
        const resultText = JSON.stringify(jsonObject, null, 2);

        // Store the combined result for all languages
        setTranslatedText(resultText);
        // 写进 allResults 而非直接 setTranslationResults:本分支结束后下方还有
        // 无条件的 setTranslationResults(allResults) —— 直接 set 会被空对象立刻
        // 覆盖(state 批处理取末次写),Export All 按钮永远不出现。
        allResults.combined = resultText;
        history.enqueue(resultText);

        // Handle direct export if enabled
        if (directExport) {
          // generateFileName 与其它导出路径一致,尊重用户在高级设置里配置的
          // 导出文件名模板(此前这条路径手拼文件名,模板被无声忽略)。
          const fileName = multipleFiles[0]?.name || `translated.json`;
          // i18n mode merges ALL languages into ONE file → no collision, but the
          // `.i18n` segment is still needed: with the default `{name}.{ext}`
          // template the merged artifact would be named exactly like the source.
          const downloadFileName = generateFileName(fileName, "i18n", "json", true);
          const written = await downloadFile(resultText, downloadFileName, JSON_MIME);

          message.success(describeExport(t, written));
        }
      } else {
        for (const currentTargetLang of targetLangs) {
          // 取消刹车:在飞请求已被 abort 掐断(translateBatch 的 controller),
          // 这里挡住的是【下一个语言】重新开跑。
          if (isCancelRequested()) break;
          try {
            // holder 而非裸值:根节点本身是字符串时没有父节点可回写(见 collectAllKeys)。
            const root: { v: JsonValue } = { v: JSON.parse(JSON.stringify(originalJsonObject)) };

            // 收集器只做遍历与回写定位;编排全在 translateCollected → translateBatch。
            const nodes = collectSafely(() => {
              if (translateMode === "allKeys") return collectAllKeys(root);
              if (translateMode === "nodeKeys") return collectNodeKeys(root.v, nodeKeysPath);
              if (translateMode === "keyMapping") {
                const { nodes, skipped } = collectKeyMapping(root.v);
                if (skipped > 0 && missingMappingTargets === 0) {
                  // Each locale starts from the same source with the same mappings.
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

            // removeChars is applied per-translation (applyRemoveChars at each
            // write-back), NOT to this serialized string — see applyRemoveChars.
            const resultText = JSON.stringify(root.v, null, 2);
            // Store result for this language
            allResults[currentTargetLang] = resultText;
            history.enqueue(resultText);

            // If direct export is enabled, download the file immediately
            if (directExport) {
              const fileName = multipleFiles[0]?.name || `translated.json`;
              const downloadFileName = generateFileName(fileName, currentTargetLang, "json", multiLanguageMode);
              if (zipActive) {
                zipEntries.push({ name: downloadFileName, content: resultText });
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

      // Update state with all translation results. Merge, don't replace: a scoped
      // retry only rebuilds the failed langs — successful langs' entries must
      // survive for Export All / per-lang cards. Fresh runs went through
      // clearResults above (prev = {}), so merge degenerates to replace there.
      setTranslationResults((prev) => ({ ...prev, ...allResults }));

      // Keep backward compatibility for single language mode
      if (!multiLanguageMode && allResults[targetLanguage]) {
        setTranslatedText(allResults[targetLanguage]);
      }

      await flushZip(isCancelRequested() || hadRunFailures());
    } catch (error: unknown) {
      console.error("Translation process error:", error);
      if (isCascadedAbort(error)) {
        // Auth error already surfaced via the inner catch — silently exit.
      } else if (isNetworkError(error)) {
        message.error(t("networkUnavailable"), 10);
      } else if (isAbortError(error)) {
        message.error(t("translationTimeout"), 10);
      } else {
        message.error(`${describeError(error, t)} ${t("translationError")}`, 10);
      }
    } finally {
      if (missingMappingTargets > 0 && !isDisposed()) {
        message.warning(tJson("mappingMissingTargets", { count: missingMappingTargets }), 10);
      }
    }
  };

  // runTranslation 返回 true 才弹成功:取消 / 离开 / 任何行或语言失败都不弹,免得跟失败面板对冲。
  const handleTranslate = async () => {
    setPendingZip(null);
    const ok = await runTranslation(performJson, sourceText);
    if (ok && !directExport) message.success(t("textProcessed"));
  };

  const retryZipExport = async () => {
    if (!pendingZip || isRetryingZip) return;

    setIsRetryingZip(true);
    try {
      const written = await finalizeBatchZip({ ...pendingZip, t, message });
      if (written && !isDisposed()) setPendingZip(null);
    } finally {
      setIsRetryingZip(false);
    }
  };

  const exportAllFiles = async () => {
    if (multiLanguageMode && Object.keys(translationResults).length > 0) {
      const exportedFiles = [];
      const failedLabels: string[] = [];
      // Mirror the per-lang cards (which filter by targetLanguages): a scoped retry
      // keeps prior successful langs in translationResults via merge, so a lang the
      // user deselected between runs must not resurface as an exported file. Keep
      // "combined" — i18nMode's single merged artifact, not a lang code.
      // ⚠ 只在【当前就是 i18n 模式】时才算数:换模式不跑一遍的话,上一轮 i18n
      // 模式留下的 combined 还在里面 —— 混进这轮的产物清单,用户会拿到一份
      // 上一轮的旧合并件(打包时它也会进 ZIP)。
      const languageCodes = Object.keys(translationResults).filter((c) => (c === "combined" ? translateMode === "i18nMode" : targetLanguages.includes(c)));

      // i18nMode 的合并产物只有一份，打包只会多一层壳；其余多语言模式的多份产物按
      // 【真实内容】算体积 —— 那与运行期那条路是同一个量纲（都是最终产物的字节数，
      // 运行期拿的是发请求前的保守代理）。两条路的差别只在【什么时候拒绝】：
      // 运行期早拒绝能省下一整轮等待，这里产物已经成形，迟拒绝没有收益 ——
      // 退回逐文件下载反而会被浏览器的多文件下载拦下。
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
            message,
          });
          return;
        }
        message.warning(
          t("zipTooLarge", {
            size: Math.ceil(bytes / (1024 * 1024)),
            limit: Math.ceil(ZIP_MAX_ESTIMATED_BYTES / (1024 * 1024)),
          }),
          10,
        );
      }

      for (const langCode of languageCodes) {
        try {
          const fileName = await handleExportFile(langCode);
          exportedFiles.push(fileName);
        } catch (error) {
          console.error(`${langCode} Export Failure:`, error);
          // "combined" 是内部哨兵，不是语言码；失败提示不能把它原样吐给用户。
          failedLabels.push(langCode === "combined" ? tJson("i18nMode") : sourceOptions.find((option) => option.value === langCode)?.label || langCode);
        }
      }
      if (exportedFiles.length > 0) {
        // 不要在「已导出」前面拼计数：zh 会读成「1 已导出: …」，其余语种同样
        // 缺量词/动词。列表本身已经说明导出几个。
        message.success(`${t("exportedFile")}: ${exportedFiles.join(", ")}`, 10);
      }
      if (failedLabels.length > 0) {
        message.warning(t("partialExportFailed", { items: failedLabels.join(", ") }), 10);
      }
    } else {
      const fileName = await handleExportFile();
      message.success(t("fileExported", { fileName }));
    }
  };

  const availableResultLangs = useMemo(
    () => (multiLanguageMode && translateMode !== "i18nMode" ? targetLanguages.filter((code) => Boolean(translationResults[code])) : []),
    [multiLanguageMode, translateMode, targetLanguages, translationResults],
  );
  const activeResultLang = selectedResultLang && availableResultLangs.includes(selectedResultLang) ? selectedResultLang : availableResultLangs[0] ?? null;
  const showFallbackExportAll = !showResults && !pendingZip && multiLanguageMode && Object.keys(translationResults).length > 0;

  return (
    <Spin spinning={isFileProcessing} description={t("pleaseWait")} size="large">
      <div className={styles.workspace}>
        <div className={styles.workbenchGrid}>
          {/* Left Column: Source Area */}
          <div className={styles.paneCol}>
            <UploadSourceCard upload={{
              ...upload,
              setSourceText: (value) => {
                if (value !== sourceText && (pendingZip || (translateMode === "i18nMode" && multiLanguageMode))) clearResults();
                setSourceText(value);
              },
            }} stats={sourceStats} fileTypes={uploadFileTypes} locked={isTranslating || isRetryingZip} onClear={clearResults} onSourceChange={clearResults} />

            {(pendingZip || !(isTranslating || runCancelled || (progressPercent > 0 && progressPercent < 100))) && (
              <div className={styles.actionFooter}>
                <Flex gap="small" wrap>
                  <Button
                    type="primary"
                    size="large"
                    block={!showFallbackExportAll}
                    onClick={handleTranslate}
                    loading={isTranslating}
                    disabled={isTranslating || isRetryingZip || undefined}
                    icon={<GlobalOutlined spin={isTranslating} aria-hidden />}
                    className={showFallbackExportAll ? `flex-1 ${styles.translateBtn}` : styles.translateBtn}>
                    {multiLanguageMode ? `${t("translate")} | ${joinLanguageCount(t("totalLanguages"), targetLanguages.length || 0)}` : t("translate")}
                  </Button>

                  {showFallbackExportAll && (
                    <Button icon={<ExportOutlined aria-hidden />} onClick={exportAllFiles} size="large">
                      {t("exportAllFile")}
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
                action={(
                  <Button size="small" onClick={retryZipExport} loading={isRetryingZip} disabled={isRetryingZip || undefined} aria-label={tJson("retryZipExport")}>
                    {tJson("retryZipExport")}
                  </Button>
                )}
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
                failed={failedCount > 0 || failedLangs.length > 0 || runHadFailures}
                lineFailures={failedCount > 0}
                currentCount={progressInfo.current}
                totalCount={progressInfo.total}
                runContext={runContext}
                currentLangLabel={
                  runContext.targetLang && (multiLanguageMode && targetLanguages.length > 1 || (runContext.targetCount ?? 0) > 1)
                    ? (sourceOptions.find((option) => option.value === runContext.targetLang)?.label ?? runContext.targetLang)
                    : undefined
                }
              />
            )}
          </div>

          {/* Right Column: Settings and Configuration */}
          <div className={styles.paneCol}>
            <Card
              title={t("configuration")}
              extra={
                <Space size={4}>
                  <TranslationSettingsExport disabled={isTranslating} onExport={exportSettings} />
                  <Tooltip title={t("importSettingTooltip")}>
                    <Button
                      type="text"
                      icon={<ImportOutlined aria-hidden />}
                      size="small"
                      disabled={isTranslating}
                      onClick={async () => {
                        await importSettings();
                      }}
                      aria-label={t("importSettingTooltip")}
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
                  disabled={isTranslating}
                />
              </Form>

              <ApiStatusBlock disabled={isTranslating} />

              <div className={styles.optionSection}>
                <div className={styles.sectionHeading}>
                  <FileTextOutlined aria-hidden />
                  <span>{t("translationMode")}</span>
                </div>

                <ConfigProvider componentDisabled={isTranslating}>
                  <Form layout="vertical" className="w-full">
                    <Form.Item className="!mb-2">
                      <Select
                        value={translateMode}
                        onChange={(mode) => {
                          setTranslateMode(mode);
                          clearResults();
                        }}
                        options={[
                          { label: tJson("allKeys"), value: "allKeys" },
                          { label: tJson("nodeKeys"), value: "nodeKeys" },
                          { label: tJson("keyMapping"), value: "keyMapping" },
                          { label: tJson("selectiveKey"), value: "selectiveKey" },
                          { label: tJson("i18nMode"), value: "i18nMode" },
                        ]}
                        aria-label={t("translationMode")}
                      />
                    </Form.Item>

                    <Form.Item label={tJson("placeholderSyntax")} className={translateMode === "allKeys" ? "!mb-0" : "!mb-2"}>
                      <Select<JsonPlaceholderMode>
                        aria-label={tJson("placeholderSyntax")}
                        value={activePlaceholderMode}
                        disabled={isTranslating || isRetryingZip}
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
                    </Form.Item>

                    {/* Mode-specific configurations */}
                    {translateMode === "keyMapping" && (
                      <div className={styles.modeInnerBox}>
                        <Flex component="label" className="cursor-pointer !mb-2" justify="space-between" align="center">
                          <Text type="secondary">{tJson("keyMapping")}</Text>
                          <Tooltip title={tJson("keyMappingTooltip")} placement="top">
                            <Switch
                              size="small"
                              checked={showSimpleInput}
                              onChange={setShowSimpleInput}
                              checkedChildren={tJson("toggleKeyOriginal")}
                              unCheckedChildren={tJson("toggleKeyMapping")}
                              aria-label={tJson("keyMapping")}
                            />
                          </Tooltip>
                        </Flex>

                        {showSimpleInput ? (
                          <Form.Item
                            label={tJson("keyToTranslate")}
                            extra={tJson("keyToTranslateExtra")}
                            className="!mb-0">
                            {quickPickKeys.length > 0 && (
                              <div style={{ maxHeight: 120, overflowY: "auto", overflowX: "hidden" }} className="mb-2">
                                <Typography.Text type="secondary" style={{ display: "block", marginBottom: 4 }}>
                                  <InfoCircleOutlined aria-hidden /> {tJson("quickPickKeys")}:
                                </Typography.Text>
                                <Flex wrap="wrap" gap="small" align="center">
                                  {quickPickKeys.map((key) => {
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
                            )}
                            <Input
                              value={simpleInputKey}
                              onChange={(e) => setSimpleInputKey(e.target.value)}
                              placeholder={`${t("example")}: nameEn,en,verseEn`}
                              aria-label={tJson("keyToTranslate")}
                            />
                          </Form.Item>
                        ) : (
                          <KeyMappingInput keyMappings={keyMappings} setKeyMappings={setKeyMappings} suggestions={collectStringFieldNames(sourceText)} />
                        )}
                      </div>
                    )}

                    {translateMode === "selectiveKey" && (
                      <div className={styles.modeInnerBox}>
                        <Text dir="ltr" style={{ display: "block", overflowWrap: "anywhere", marginBottom: token.marginXS }}>
                          {`${t("example")}: {"item1": {"title": "Hello"}}`}
                        </Text>
                        {selectiveSuggestions && !selectiveSuggestions.supported && <Text type="warning" role="status">{selectiveStructureHint}</Text>}
                        <Form.Item label={tJson("startKey")} htmlFor="json-selective-start" extra={tJson("StartKeyExtra")} validateStatus={selectiveSuggestions?.startMissing ? "warning" : undefined} help={selectiveSuggestions?.startMissing ? <span id="json-selective-start-hint">{tJson("selectiveStartMissing", { key: selectiveStartKey })}</span> : undefined} className="!mb-1">
                          <JSONFieldInput id="json-selective-start" value={selectiveStartKey} onChange={setSelectiveStartKey} suggestions={selectiveSuggestions?.starts ?? []} placeholder={`${t("example")}: fetchError`} aria-label={tJson("startKey")} aria-describedby={selectiveSuggestions?.startMissing ? "json-selective-start-hint" : undefined} />
                        </Form.Item>
                        <Form.Item label={tJson("fieldToTranslate")} extra={tJson("fieldToTranslateExtra")} className="!mb-0">
                          <JSONFieldInput value={selectiveField} onChange={setSelectiveField} suggestions={selectiveSuggestions?.fields ?? []} multiple placeholder={`${t("example")}: message`} aria-label={tJson("fieldToTranslate")} />
                        </Form.Item>
                      </div>
                    )}

                    {translateMode === "nodeKeys" && (
                      <div className={styles.modeInnerBox}>
                        <Form.Item label={tJson("nodeToTranslate")} extra={`${tJson("nodeToTranslateExtra")} ${tJson("multiValueHint")}`} className="!mb-0">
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
                        <Text type="secondary" style={{ display: "block", fontSize: token.fontSizeSM }}>
                          {tJson("i18nModeExtra")}
                        </Text>
                        <Text
                          type="secondary"
                          dir="ltr"
                          style={{ display: "block", direction: "ltr", textAlign: "left", fontFamily: "var(--font-mono)", fontSize: token.fontSizeSM }}>
                          {`${t("example")}: {"key": {"en": "text", "zh": "文本"}}`}
                        </Text>
                      </div>
                    )}
                  </Form>
                </ConfigProvider>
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
                        disabled={isTranslating}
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
                          {multiLanguageMode && translateMode !== "i18nMode" && (
                            <ToggleRow label={t("zipMultiLanguage")} tooltip={t("zipMultiLanguageTooltip")}>
                              <Switch size="small" checked={zipMultiLanguage} onChange={setZipMultiLanguage} disabled={isTranslating} aria-label={t("zipMultiLanguage")} />
                            </ToggleRow>
                          )}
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
        <TranslateFailurePanel count={failedCount} lines={failedLines} failedLangs={failedLangs} reason={failedReason} disabled={isTranslating || isRetryingZip} onRetry={() => runRetry(handleTranslate)} />

        {/* Unified Results Section */}
        {showResults && (translatedText || availableResultLangs.length > 0) && (
          <div className={styles.resultSection} ref={resultRef}>
            {availableResultLangs.length > 0 && activeResultLang ? (
              <section className={styles.outputCard}>
                <div className={styles.outputHeader}>
                  <div className={styles.outputTitleGroup}>
                    <span aria-hidden className={styles.accentDot} />
                    <span className={styles.outputTitle}>{t("translationResult")}</span>
                    <Tag className="font-mono" style={{ margin: 0 }}>{availableResultLangs.length}</Tag>
                  </div>

                  <div className={styles.outputActions}>
                    <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => copyToClipboard(translationResults[activeResultLang])}>
                      {t("copy")}
                    </Button>
                    <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => copyToClipboard(stripJsonWrapper(translationResults[activeResultLang]))}>
                      {tJson("copyNode")}
                    </Button>
                    <Button
                      size="small"
                      type={pendingZip ? "primary" : "default"}
                      icon={<DownloadOutlined aria-hidden />}
                      onClick={async () => {
                        const fileName = await handleExportFile(activeResultLang);
                        message.success(t("fileExported", { fileName }));
                      }}>
                      {t("exportFile")}
                    </Button>
                    {!pendingZip && (
                      <Button type="primary" size="small" icon={<ExportOutlined aria-hidden />} onClick={exportAllFiles}>
                        {t("exportAllFile")}
                      </Button>
                    )}
                  </div>
                </div>

                <div className={styles.langTabStrip} role="group" aria-label={t("targetLanguage")}>
                  {availableResultLangs.map((langCode) => {
                    const langLabel = sourceOptions.find((option) => option.value === langCode)?.label || langCode;
                    const isActive = langCode === activeResultLang;
                    return (
                      <button
                        type="button"
                        key={langCode}
                        className={`${styles.langTab} ${isActive ? styles.langTabActive : ""}`}
                        aria-pressed={isActive}
                        onClick={() => setSelectedResultLang(langCode)}>
                        {langLabel}
                      </button>
                    );
                  })}
                </div>

                <div className={styles.outputBody}>
                  {availableResultLangs.map((langCode) => {
                    const langLabel = sourceOptions.find((option) => option.value === langCode)?.label || langCode;
                    return (
                      <div key={langCode} style={{ display: langCode === activeResultLang ? undefined : "none" }}>
                        <TextArea
                          value={translationResults[langCode]}
                          rows={10}
                          readOnly
                          aria-label={`${t("translationResult")} - ${langLabel}`}
                          className={styles.rawTextarea}
                        />
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : translatedText ? (
              <section className={styles.outputCard}>
                <div className={styles.outputHeader}>
                  <div className={styles.outputTitleGroup}>
                    <span aria-hidden className={styles.accentDot} />
                    <span className={styles.outputTitle}>{t("translationResult")}</span>
                  </div>

                  <div className={styles.outputActions}>
                    <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => copyToClipboard(translatedText)}>
                      {t("copy")}
                    </Button>
                    <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => copyToClipboard(stripJsonWrapper(translatedText))}>
                      {tJson("copyNode")}
                    </Button>
                    <Button
                      type={!multiLanguageMode || pendingZip ? "primary" : "default"}
                      size="small"
                      icon={<DownloadOutlined aria-hidden />}
                      onClick={async () => {
                        const fileName = await handleExportFile();
                        message.success(t("fileExported", { fileName }));
                      }}>
                      {t("exportFile")}
                    </Button>
                    {!pendingZip && multiLanguageMode && Object.keys(translationResults).length > 0 && (
                      <Button type="primary" size="small" icon={<ExportOutlined aria-hidden />} onClick={exportAllFiles}>
                        {t("exportAllFile")}
                      </Button>
                    )}
                  </div>
                </div>

                <div className={styles.outputBody}>
                  <TextArea
                    value={resultStats.isTooLong ? resultStats.displayText : translatedText}
                    rows={10}
                    readOnly
                    aria-label={t("translationResult")}
                    className={styles.rawTextarea}
                  />
                  <StatsFooter charCount={resultStats.charCount} lineCount={resultStats.lineCount} isReadOnly={resultStats.isTooLong} />
                </div>
              </section>
            ) : null}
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
