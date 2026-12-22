"use client";

import PreviewTextArea from "@/app/components/PreviewTextArea";
import { useMemo, useRef, useState } from "react";
import { Button, Empty, Input, Segmented, Tag, Typography } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useTranslations } from "next-intl";
import { textAreaSizing, getTextPreview, JSON_COMPARE_LINES as COMPARE_MAX_LINES, JSON_PREVIEW_CHARS } from "@/app/lib/largeTextPolicy";
import { preprocessJson } from "@/app/utils/jsonUtils";
import { extractJsonLeafPairs, type JsonSegment } from "./jsonInspector";
import styles from "./jsonTranslator.module.css";


const PAIRS_PAGE_SIZE = 100;

interface JsonPairsReviewProps {
  sourceText: string;
  translatedText: string;
  targetDir: "ltr" | "rtl";
  i18nSourceField?: string;
  readOnly?: boolean;
  onEditLeaf: (segments: JsonSegment[], nextValue: string) => void;
}

export const JsonPairsReview = ({
  sourceText,
  translatedText,
  targetDir,
  i18nSourceField,
  readOnly = false,
  onEditLeaf,
}: JsonPairsReviewProps) => {
  const tJson = useTranslations("JSONTranslator");
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "changed">("all");
  const [visibleLimit, setVisibleLimit] = useState(PAIRS_PAGE_SIZE);

  const extraction = useMemo(
    () => extractJsonLeafPairs(sourceText, translatedText, { i18nSourceField }),
    [sourceText, translatedText, i18nSourceField],
  );

  const filteredPairs = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return extraction.pairs.filter((pair) => {
      if (filterMode === "changed" && !pair.changed) return false;
      if (!normalized) return true;
      return (
        pair.path.toLowerCase().includes(normalized) ||
        pair.source.toLowerCase().includes(normalized) ||
        pair.translated.toLowerCase().includes(normalized)
      );
    });
  }, [extraction.pairs, filterMode, query]);

  const visiblePairs = filteredPairs.slice(0, visibleLimit);

  return (
    <div>
      <div className={styles.pairsToolbar}>
        <div className={styles.pairsControls}>
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined aria-hidden />}
            placeholder={tJson("pairsSearchPlaceholder")}
            aria-label={tJson("pairsSearchPlaceholder")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setVisibleLimit(PAIRS_PAGE_SIZE);
            }}
            className={styles.pairsSearch}
          />
          <Segmented
            size="small"
            value={filterMode}
            onChange={(val) => {
              setFilterMode(val as "all" | "changed");
              setVisibleLimit(PAIRS_PAGE_SIZE);
            }}
            options={[
              { label: `${tJson("pairsFilterAll")} (${extraction.pairs.length})`, value: "all" },
              { label: `${tJson("pairsFilterChanged")} (${extraction.changedCount})`, value: "changed" },
            ]}
          />
        </div>
        <span className={styles.pairsCount}>
          {tJson("pairsShowing", { shown: visiblePairs.length, total: filteredPairs.length })}
        </span>
      </div>

      {extraction.truncated && (
        <Typography.Text type="secondary" role="status" className="mb-2 block">
          {tJson("pairsTruncated")}
        </Typography.Text>
      )}
      {filteredPairs.length === 0 ? (
        (!extraction.truncated || extraction.pairs.length > 0) && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tJson("pairsEmpty")} />
        )
      ) : (
        <div className={styles.pairsTable}>
          <div className={styles.pairsHead} aria-hidden>
            <span>{tJson("pairsColPath")}</span>
            <span>{tJson("pairsColSource")}</span>
            <span>{tJson("pairsColTarget")}</span>
          </div>
          <div className={styles.pairsList}>
            {visiblePairs.map((pair) => (
              <div
                key={pair.id}
                className={`${styles.pairsRow} ${pair.changed ? styles.pairsRowChanged : ""}`}>
                <span dir="ltr" className={styles.pairsPath} title={pair.path}>
                  {pair.path}
                </span>
                <span dir="auto" className={styles.pairsSource}>
                  {getTextPreview(pair.source || "—").displayText}
                </span>
                <div className={styles.pairsTargetWrap}>
                  <PreviewTextArea
                    variant="borderless"
                    {...textAreaSizing(pair.translated, 1, 4)}
                    value={pair.translated}
                    readOnly={readOnly}
                    dir={targetDir}
                    aria-label={pair.path}
                    className={styles.pairsTargetInput}
                    onEdit={(text) => onEditLeaf(pair.segments, text)}
                  />
                </div>
              </div>
            ))}
          </div>
          {filteredPairs.length > visiblePairs.length && (
            <div className={styles.pairsMoreRow}>
              <Button size="small" onClick={() => setVisibleLimit((prev) => prev + PAIRS_PAGE_SIZE)}>
                {tJson("pairsLoadMore", { count: Math.min(PAIRS_PAGE_SIZE, filteredPairs.length - visiblePairs.length) })}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface JsonSideBySideCompareProps {
  sourceText: string;
  translatedText: string;
  targetDir: "ltr" | "rtl";
  langLabel?: string;
}

const formatCompareSource = (raw: string): string => {
  if (!raw.trim() || raw.length > JSON_PREVIEW_CHARS) return raw;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    try {
      return JSON.stringify(preprocessJson(raw), null, 2);
    } catch {
      return raw;
    }
  }
};

export const JsonSideBySideCompare = ({
  sourceText,
  translatedText,
  targetDir,
  langLabel,
}: JsonSideBySideCompareProps) => {
  const tJson = useTranslations("JSONTranslator");
  const sourceRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLDivElement>(null);
  const syncingRef = useRef<"source" | "target" | null>(null);

  const handleScroll = (from: "source" | "target") => {
    if (syncingRef.current && syncingRef.current !== from) return;
    const srcEl = from === "source" ? sourceRef.current : targetRef.current;
    const dstEl = from === "source" ? targetRef.current : sourceRef.current;
    if (!srcEl || !dstEl) return;
    const srcMax = Math.max(1, srcEl.scrollHeight - srcEl.clientHeight);
    const dstMax = Math.max(0, dstEl.scrollHeight - dstEl.clientHeight);
    const ratio = srcEl.scrollTop / srcMax;
    syncingRef.current = from;
    dstEl.scrollTop = ratio * dstMax;
    requestAnimationFrame(() => {
      syncingRef.current = null;
    });
  };

  const formattedSource = useMemo(() => formatCompareSource(sourceText), [sourceText]);
  const source = getTextPreview(formattedSource);
  const target = getTextPreview(translatedText);
  const sourceLines = useMemo(() => source.displayText.split(/\r?\n/, COMPARE_MAX_LINES + 1), [source.displayText]);
  const targetLines = useMemo(() => target.displayText.split(/\r?\n/, COMPARE_MAX_LINES + 1), [target.displayText]);
  const useLineView = !source.isTooLong && !target.isTooLong && sourceLines.length <= COMPARE_MAX_LINES && targetLines.length <= COMPARE_MAX_LINES;

  return (
    <div className={styles.compareGrid}>
      <div className={styles.comparePane}>
        <div className={styles.comparePaneHead}>
          <span>{tJson("compareSourceHeading")}</span>
        </div>
        <div ref={sourceRef} onScroll={() => handleScroll("source")} className={styles.comparePaneBody}>
          {useLineView ? (
            <div dir="ltr" className={styles.compareCode}>
              {sourceLines.map((line, index) => {
                const changed = targetLines[index] !== undefined && targetLines[index] !== line;
                return (
                  <div key={index} className={`${styles.compareLine} ${changed ? styles.compareLineChanged : ""}`}>
                    <span className={styles.compareLineNo}>{index + 1}</span>
                    <span className={styles.compareLineText}>{line || " "}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <pre dir="ltr" className={styles.compareRawPre}>
              {source.displayText}
            </pre>
          )}
        </div>
      </div>

      <div className={styles.comparePane}>
        <div className={styles.comparePaneHead}>
          <span>{tJson("compareTranslatedHeading")}</span>
          {langLabel && <Tag style={{ margin: 0 }}>{langLabel}</Tag>}
        </div>
        <div ref={targetRef} onScroll={() => handleScroll("target")} className={styles.comparePaneBody}>
          {useLineView ? (
            <div dir="ltr" className={styles.compareCode}>
              {targetLines.map((line, index) => {
                const changed = sourceLines[index] !== undefined && sourceLines[index] !== line;
                return (
                  <div key={index} className={`${styles.compareLine} ${changed ? styles.compareLineChanged : ""}`}>
                    <span className={styles.compareLineNo}>{index + 1}</span>
                    <span dir={targetDir === "rtl" ? "auto" : "ltr"} className={styles.compareLineText}>
                      {line || " "}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <pre dir={targetDir === "rtl" ? "auto" : "ltr"} className={styles.compareRawPre}>
              {target.displayText}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};
