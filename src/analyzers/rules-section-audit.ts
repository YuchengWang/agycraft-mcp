import type { SupportedLocale } from "../i18n.js";
import {
  estimateTokens,
  type RulesHygieneCheckSummary,
} from "./rules-hygiene.js";

export interface RuleSectionDocument {
  label: string;
  content: string;
}

export interface RuleSectionDuplicate {
  primary_label: string;
  duplicate_label: string;
  heading: string;
  similarity_pct: number;
  estimated_duplicate_tokens: number;
  snippet_preview: string;
}

export type LazyLoadReason =
  | "large_code_block"
  | "large_table"
  | "long_reference_section";

export interface LazyLoadCandidate {
  label: string;
  heading: string;
  reason: LazyLoadReason;
  tokens: number;
  bytes: number;
  fix_hint: string;
}

export interface RuleSectionAuditOptions {
  locale?: SupportedLocale;
  similarityThreshold?: number;
  minSectionChars?: number;
  minSectionLines?: number;
  minCodeBlockLines?: number;
  minCodeBlockChars?: number;
  minTableDataRows?: number;
  minTableChars?: number;
  minLongSectionTokens?: number;
}

export interface RuleSectionAuditResult {
  section_duplicates: RuleSectionDuplicate[];
  lazy_load_candidates: LazyLoadCandidate[];
  estimated_resident_savings_tokens: number;
}

interface LineRange {
  startLine: number;
  endLine: number;
}

interface ParsedBlock {
  label: string;
  heading: string;
  startLine: number;
  endLine: number;
  rawText: string;
  normalizedText: string;
  normalizedLines: Set<string>;
  tokensSet: Set<string>;
  estimatedTokens: number;
  estimatedBytes: number;
}

interface ParsedSection extends ParsedBlock {
  paragraphs: ParsedBlock[];
}

interface ParsedDocument {
  label: string;
  lines: string[];
  sections: ParsedSection[];
  codeBlocks: Array<{ heading: string; startLine: number; endLine: number; contentLines: number; rawText: string }>;
  tables: Array<{ heading: string; startLine: number; endLine: number; dataRows: number; rawText: string }>;
}

const DEFAULT_SIMILARITY_THRESHOLD = 0.8;
const DEFAULT_MIN_SECTION_CHARS = 80;
const DEFAULT_MIN_SECTION_LINES = 2;
const DEFAULT_MIN_CODE_BLOCK_LINES = 15;
const DEFAULT_MIN_CODE_BLOCK_CHARS = 600;
const DEFAULT_MIN_TABLE_DATA_ROWS = 10;
const DEFAULT_MIN_TABLE_CHARS = 600;
const DEFAULT_MIN_LONG_SECTION_TOKENS = 400;
const SNIPPET_PREVIEW_MAX_CHARS = 80;

const LAZY_HEADING_PATTERN =
  /(troubleshoot|playbook|example|schema|reference|cookbook|排障|排查|示例|手册|参考)/i;

const FENCE_OPEN_PATTERN = /^(`{3,}|~{3,})/;
const HEADING_PATTERN = /^(#{1,3})\s+(.+?)\s*#*$/;
const SEPARATOR_LINE_PATTERN = /^[-*_=\s]{3,}$/;
const TABLE_SEPARATOR_PATTERN = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/;

function isDecorativeLine(trimmed: string): boolean {
  if (!trimmed) return true;
  if (SEPARATOR_LINE_PATTERN.test(trimmed)) return true;
  if (HEADING_PATTERN.test(trimmed)) return true;
  return false;
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenizeForSimilarity(normalized: string): Set<string> {
  const tokens = new Set<string>();
  if (!normalized) return tokens;

  const parts = normalized.split(" ");
  for (const part of parts) {
    if (!part) continue;
    // Detect CJK characters to emit character bigrams for better CJK similarity
    let hasCjk = false;
    for (let i = 0; i < part.length; i++) {
      const code = part.codePointAt(i) ?? 0;
      if (
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x3040 && code <= 0x30ff) ||
        (code >= 0xac00 && code <= 0xd7af)
      ) {
        hasCjk = true;
        break;
      }
    }
    if (hasCjk) {
      if (part.length === 1) {
        tokens.add(part);
      } else {
        for (let i = 0; i < part.length - 1; i++) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

function redactSnippetText(raw: string): string {
  let text = raw
    // Redact Bearer tokens
    .replace(/\bBearer\s+[A-Za-z0-9._\-+=]+/gi, "Bearer [REDACTED]")
    // Redact common API key prefixes
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xox[baprs]|AIza)[A-Za-z0-9_\-]{12,}\b/g, "[REDACTED]")
    // Redact explicit secret assignments
    .replace(
      /\b(api[_-]?key|token|secret|password|passwd|credential)\s*[:=]\s*["']?[^\s"',;]{4,}["']?/gi,
      "$1=[REDACTED]",
    )
    // Redact emails
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[EMAIL]")
    // Redact Unix absolute paths containing user home or deep directories
    .replace(/(?:\/home\/[^/\s"'`)]+|\/Users\/[^/\s"'`)]+)(?:\/[^\s"'`)]*)?/g, "[PATH]")
    // Redact home-relative paths (~/... or ~user/...)
    .replace(/(?:^|(?<=[\s"'`(]))~[^/\s"'`)]*\/[^\s"'`)]*/g, "[PATH]")
    // Redact Windows absolute paths (backslash and forward-slash forms)
    .replace(/[A-Za-z]:\\(?:[^\s"'`)]+\\)*[^\s"'`)]*/g, "[PATH]")
    .replace(/\b[A-Za-z]:\/(?:[^\s"'`)]+\/)*[^\s"'`)]*/g, "[PATH]");

  text = text.replace(/\s+/g, " ").trim();
  if (text.length > SNIPPET_PREVIEW_MAX_CHARS) {
    return `${text.slice(0, SNIPPET_PREVIEW_MAX_CHARS - 3).trimEnd()}...`;
  }
  return text;
}

function buildSnippetPreview(rawText: string): string {
  const lines = rawText.split(/\r?\n/);
  const chosen: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FENCE_OPEN_PATTERN.test(trimmed)) continue;
    if (SEPARATOR_LINE_PATTERN.test(trimmed)) continue;
    chosen.push(trimmed);
    if (chosen.join(" ").length >= SNIPPET_PREVIEW_MAX_CHARS) break;
  }
  return redactSnippetText(chosen.join(" "));
}

function buildParsedBlock(
  label: string,
  heading: string,
  lines: string[],
  startLine: number,
  endLine: number,
  minChars: number,
  minLines: number,
): ParsedBlock | null {
  const slice = lines.slice(startLine, endLine + 1);
  const rawText = slice.join("\n").trim();
  if (!rawText) return null;

  const normalizedLines = new Set<string>();
  let substantialLineCount = 0;
  for (const line of slice) {
    const trimmed = line.trim();
    if (isDecorativeLine(trimmed)) continue;
    substantialLineCount += 1;
    const normLine = normalizeForComparison(trimmed);
    if (normLine.length >= 6) {
      normalizedLines.add(normLine);
    }
  }

  // Filter out empty headings, decorative rules, and trivial single-line fragments
  const normalizedText = normalizeForComparison(
    slice.filter((l) => !isDecorativeLine(l.trim())).join("\n"),
  );
  if (!normalizedText) return null;

  const meetsCharThreshold = normalizedText.length >= minChars;
  const meetsLineThreshold =
    substantialLineCount >= minLines && normalizedText.length >= 24;
  if (!meetsCharThreshold && !meetsLineThreshold) {
    return null;
  }

  const est = estimateTokens(rawText);
  return {
    label,
    heading,
    startLine,
    endLine,
    rawText,
    normalizedText,
    normalizedLines,
    tokensSet: tokenizeForSimilarity(normalizedText),
    estimatedTokens: est.tokens,
    estimatedBytes: est.bytes,
  };
}

function isTableLine(trimmed: string): boolean {
  if (!trimmed.includes("|")) return false;
  // Require at least two pipe characters or leading/trailing pipe with content
  const pipeCount = (trimmed.match(/\|/g) ?? []).length;
  return pipeCount >= 2 || (trimmed.startsWith("|") && trimmed.length >= 3);
}

function splitParagraphRanges(
  lines: string[],
  sectionStart: number,
  sectionEnd: number,
): LineRange[] {
  const ranges: LineRange[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let currentStart: number | null = null;

  for (let i = sectionStart; i <= sectionEnd; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (inFence) {
      if (
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        /^[`~]+\s*$/.test(trimmed)
      ) {
        inFence = false;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      inFence = true;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      if (currentStart === null) currentStart = i;
      continue;
    }

    if (trimmed === "") {
      if (currentStart !== null) {
        ranges.push({ startLine: currentStart, endLine: i - 1 });
        currentStart = null;
      }
      continue;
    }

    if (currentStart === null) {
      currentStart = i;
    }
  }

  if (currentStart !== null) {
    ranges.push({ startLine: currentStart, endLine: sectionEnd });
  }

  return ranges;
}

function parseDocument(
  doc: RuleSectionDocument,
  minSectionChars: number,
  minSectionLines: number,
): ParsedDocument {
  const lines = doc.content.split(/\r?\n/);
  const headings: Array<{ line: number; heading: string }> = [];
  const codeBlocks: ParsedDocument["codeBlocks"] = [];
  const tables: ParsedDocument["tables"] = [];

  let currentHeading = "";
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStart = -1;
  let fenceHeading = "";

  // First pass: headings and fenced code blocks
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (inFence) {
      if (
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        /^[`~]+\s*$/.test(trimmed)
      ) {
        const contentLines = Math.max(0, i - fenceStart - 1);
        const rawText = lines.slice(fenceStart, i + 1).join("\n");
        codeBlocks.push({
          heading: fenceHeading,
          startLine: fenceStart,
          endLine: i,
          contentLines,
          rawText,
        });
        inFence = false;
        fenceStart = -1;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      inFence = true;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      fenceStart = i;
      fenceHeading = currentHeading;
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(trimmed);
    if (headingMatch) {
      currentHeading = headingMatch[2]!.trim();
      headings.push({ line: i, heading: currentHeading });
    }
  }

  // Handle unclosed fence at EOF
  if (inFence && fenceStart >= 0) {
    const contentLines = Math.max(0, lines.length - fenceStart - 1);
    const rawText = lines.slice(fenceStart).join("\n");
    codeBlocks.push({
      heading: fenceHeading,
      startLine: fenceStart,
      endLine: lines.length - 1,
      contentLines,
      rawText,
    });
  }

  // Second pass: markdown tables outside fenced code blocks
  const isLineInFence = (idx: number): boolean =>
    codeBlocks.some((cb) => idx >= cb.startLine && idx <= cb.endLine);

  const headingAtLine = (idx: number): string => {
    let found = "";
    for (const h of headings) {
      if (h.line <= idx) found = h.heading;
      else break;
    }
    return found;
  };

  let t = 0;
  while (t < lines.length) {
    if (isLineInFence(t) || !isTableLine((lines[t] ?? "").trim())) {
      t += 1;
      continue;
    }
    const tableStart = t;
    while (t < lines.length && !isLineInFence(t) && isTableLine((lines[t] ?? "").trim())) {
      t += 1;
    }
    const tableEnd = t - 1;
    const tableLines = lines.slice(tableStart, tableEnd + 1);
    // Require a header separator row to be considered a Markdown table
    const sepIndex = tableLines.findIndex((l) =>
      TABLE_SEPARATOR_PATTERN.test(l.trim()),
    );
    if (sepIndex >= 1) {
      const dataRows = Math.max(0, tableLines.length - sepIndex - 1);
      tables.push({
        heading: headingAtLine(tableStart),
        startLine: tableStart,
        endLine: tableEnd,
        dataRows,
        rawText: tableLines.join("\n"),
      });
    }
  }

  // Build heading-delimited sections
  const sections: ParsedSection[] = [];
  const sectionSpans: Array<{ heading: string; startLine: number; endLine: number }> = [];

  if (headings.length === 0) {
    if (lines.length > 0) {
      sectionSpans.push({ heading: "", startLine: 0, endLine: lines.length - 1 });
    }
  } else {
    if (headings[0]!.line > 0) {
      sectionSpans.push({ heading: "", startLine: 0, endLine: headings[0]!.line - 1 });
    }
    for (let h = 0; h < headings.length; h++) {
      const start = headings[h]!.line;
      const end =
        h + 1 < headings.length ? headings[h + 1]!.line - 1 : lines.length - 1;
      sectionSpans.push({
        heading: headings[h]!.heading,
        startLine: start,
        endLine: end,
      });
    }
  }

  for (const span of sectionSpans) {
    const bodyStart =
      span.heading && span.startLine < span.endLine
        ? span.startLine + 1
        : span.startLine;

    const sectionBlock = buildParsedBlock(
      doc.label,
      span.heading,
      lines,
      span.startLine,
      span.endLine,
      minSectionChars,
      minSectionLines,
    );

    const paragraphRanges = splitParagraphRanges(lines, bodyStart, span.endLine);
    const paragraphs: ParsedBlock[] = [];
    for (const pr of paragraphRanges) {
      const pb = buildParsedBlock(
        doc.label,
        span.heading,
        lines,
        pr.startLine,
        pr.endLine,
        minSectionChars,
        minSectionLines,
      );
      if (pb) paragraphs.push(pb);
    }

    if (sectionBlock) {
      sections.push({ ...sectionBlock, paragraphs });
    }
  }

  return {
    label: doc.label,
    lines,
    sections,
    codeBlocks,
    tables,
  };
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function computeBlockSimilarity(a: ParsedBlock, b: ParsedBlock): number {
  if (a.normalizedText.length > 0 && a.normalizedText === b.normalizedText) {
    return 1;
  }
  const lineJaccard =
    a.normalizedLines.size >= 2 && b.normalizedLines.size >= 2
      ? jaccardSimilarity(a.normalizedLines, b.normalizedLines)
      : 0;
  const tokenJaccard = jaccardSimilarity(a.tokensSet, b.tokensSet);
  return Math.max(lineJaccard, tokenJaccard);
}

function rangesOverlap(a: LineRange, b: LineRange): boolean {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

function mergeLineRanges(ranges: LineRange[]): LineRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort(
    (a, b) => a.startLine - b.startLine || a.endLine - b.endLine,
  );
  const merged: LineRange[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (curr.startLine <= last.endLine + 1) {
      if (curr.endLine > last.endLine) {
        last.endLine = curr.endLine;
      }
    } else {
      merged.push({ startLine: curr.startLine, endLine: curr.endLine });
    }
  }
  return merged;
}

function addSavingsRange(
  map: Map<string, LineRange[]>,
  label: string,
  range: LineRange,
): void {
  const existing = map.get(label);
  if (existing) {
    existing.push(range);
  } else {
    map.set(label, [{ startLine: range.startLine, endLine: range.endLine }]);
  }
}

export function analyzeRuleSections(
  documents: RuleSectionDocument[],
  options?: RuleSectionAuditOptions,
): RuleSectionAuditResult {
  if (documents.length === 0) {
    return {
      section_duplicates: [],
      lazy_load_candidates: [],
      estimated_resident_savings_tokens: 0,
    };
  }

  const locale: SupportedLocale = options?.locale ?? "en";
  const isZh = locale === "zh";
  const similarityThreshold =
    options?.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
  const minSectionChars = options?.minSectionChars ?? DEFAULT_MIN_SECTION_CHARS;
  const minSectionLines = options?.minSectionLines ?? DEFAULT_MIN_SECTION_LINES;
  const minCodeBlockLines =
    options?.minCodeBlockLines ?? DEFAULT_MIN_CODE_BLOCK_LINES;
  const minCodeBlockChars =
    options?.minCodeBlockChars ?? DEFAULT_MIN_CODE_BLOCK_CHARS;
  const minTableDataRows =
    options?.minTableDataRows ?? DEFAULT_MIN_TABLE_DATA_ROWS;
  const minTableChars = options?.minTableChars ?? DEFAULT_MIN_TABLE_CHARS;
  const minLongSectionTokens =
    options?.minLongSectionTokens ?? DEFAULT_MIN_LONG_SECTION_TOKENS;

  const parsedDocs = documents.map((doc) =>
    parseDocument(doc, minSectionChars, minSectionLines),
  );
  const linesByLabel = new Map<string, string[]>();
  for (const pd of parsedDocs) {
    if (!linesByLabel.has(pd.label)) {
      linesByLabel.set(pd.label, pd.lines);
    }
  }

  const sectionDuplicates: RuleSectionDuplicate[] = [];
  const savingsRangesByLabel = new Map<string, LineRange[]>();

  // 1. Cross-file section & paragraph duplicate detection
  for (let i = 0; i < parsedDocs.length; i++) {
    for (let j = i + 1; j < parsedDocs.length; j++) {
      const docA = parsedDocs[i]!;
      const docB = parsedDocs[j]!;
      // Strictly cross-file only
      if (docA.label === docB.label) continue;

      const matchedRangesA: LineRange[] = [];
      const matchedRangesB: LineRange[] = [];

      // 1a. Section-level comparison first
      for (const secA of docA.sections) {
        for (const secB of docB.sections) {
          if (matchedRangesB.some((r) => rangesOverlap(r, secB))) continue;
          const sim = computeBlockSimilarity(secA, secB);
          if (sim >= similarityThreshold) {
            matchedRangesA.push({ startLine: secA.startLine, endLine: secA.endLine });
            matchedRangesB.push({ startLine: secB.startLine, endLine: secB.endLine });
            const dupTokens = Math.min(secA.estimatedTokens, secB.estimatedTokens);
            sectionDuplicates.push({
              primary_label: docA.label,
              duplicate_label: docB.label,
              heading: redactSnippetText(secA.heading || secB.heading || "(intro)"),
              similarity_pct: Math.round(sim * 100),
              estimated_duplicate_tokens: dupTokens,
              snippet_preview: buildSnippetPreview(secA.rawText),
            });
            addSavingsRange(savingsRangesByLabel, docB.label, {
              startLine: secB.startLine,
              endLine: secB.endLine,
            });
            break;
          }
        }
      }

      // 1b. Paragraph-level comparison for unmatched blocks
      const unmatchedParasA: ParsedBlock[] = [];
      for (const secA of docA.sections) {
        for (const p of secA.paragraphs) {
          if (!matchedRangesA.some((r) => rangesOverlap(r, p))) {
            unmatchedParasA.push(p);
          }
        }
      }
      const unmatchedParasB: ParsedBlock[] = [];
      for (const secB of docB.sections) {
        for (const p of secB.paragraphs) {
          if (!matchedRangesB.some((r) => rangesOverlap(r, p))) {
            unmatchedParasB.push(p);
          }
        }
      }

      const usedParaB = new Set<number>();
      for (const pA of unmatchedParasA) {
        for (let kb = 0; kb < unmatchedParasB.length; kb++) {
          if (usedParaB.has(kb)) continue;
          const pB = unmatchedParasB[kb]!;
          const sim = computeBlockSimilarity(pA, pB);
          if (sim >= similarityThreshold) {
            usedParaB.add(kb);
            const dupTokens = Math.min(pA.estimatedTokens, pB.estimatedTokens);
            sectionDuplicates.push({
              primary_label: docA.label,
              duplicate_label: docB.label,
              heading: redactSnippetText(pA.heading || pB.heading || "(intro)"),
              similarity_pct: Math.round(sim * 100),
              estimated_duplicate_tokens: dupTokens,
              snippet_preview: buildSnippetPreview(pA.rawText),
            });
            addSavingsRange(savingsRangesByLabel, docB.label, {
              startLine: pB.startLine,
              endLine: pB.endLine,
            });
            break;
          }
        }
      }
    }
  }

  sectionDuplicates.sort(
    (a, b) =>
      b.estimated_duplicate_tokens - a.estimated_duplicate_tokens ||
      b.similarity_pct - a.similarity_pct,
  );

  // 2. Lazy-load sink candidates
  const lazyLoadCandidates: LazyLoadCandidate[] = [];

  for (const pd of parsedDocs) {
    // 2a. Large fenced code blocks
    for (const cb of pd.codeBlocks) {
      if (
        cb.contentLines >= minCodeBlockLines ||
        cb.rawText.length >= minCodeBlockChars
      ) {
        const est = estimateTokens(cb.rawText);
        lazyLoadCandidates.push({
          label: pd.label,
          heading: redactSnippetText(cb.heading || "(code block)"),
          reason: "large_code_block",
          tokens: est.tokens,
          bytes: est.bytes,
          fix_hint: isZh
            ? "将该大段代码块迁移至 SKILL.md 或 references/ 示例文件，常驻规则仅保留 1 行引用路径。"
            : "Move this large code block into a SKILL.md or references/ file and keep a one-line pointer in resident rules.",
        });
        addSavingsRange(savingsRangesByLabel, pd.label, {
          startLine: cb.startLine,
          endLine: cb.endLine,
        });
      }
    }

    // 2b. Large markdown tables
    for (const tbl of pd.tables) {
      if (
        tbl.dataRows >= minTableDataRows &&
        tbl.rawText.length >= minTableChars
      ) {
        const est = estimateTokens(tbl.rawText);
        lazyLoadCandidates.push({
          label: pd.label,
          heading: redactSnippetText(tbl.heading || "(table)"),
          reason: "large_table",
          tokens: est.tokens,
          bytes: est.bytes,
          fix_hint: isZh
            ? "将该大型表格下沉至按需加载的 references/*.md 或 Skill 文档中，避免每轮注入上下文。"
            : "Offload this large table into an on-demand references/*.md or Skill document to avoid per-turn injection.",
        });
        addSavingsRange(savingsRangesByLabel, pd.label, {
          startLine: tbl.startLine,
          endLine: tbl.endLine,
        });
      }
    }

    // 2c. Long troubleshooting/playbook/example/schema/reference sections
    for (const sec of pd.sections) {
      if (
        sec.heading &&
        LAZY_HEADING_PATTERN.test(sec.heading) &&
        sec.estimatedTokens >= minLongSectionTokens
      ) {
        const redactedHeading = redactSnippetText(sec.heading);
        lazyLoadCandidates.push({
          label: pd.label,
          heading: redactedHeading,
          reason: "long_reference_section",
          tokens: sec.estimatedTokens,
          bytes: sec.estimatedBytes,
          fix_hint: isZh
            ? `将「${redactedHeading}」参考节拆分为按需加载的 SKILL.md 正文或 references/ 子文件，常驻规则仅保留触发条件。`
            : `Split the "${redactedHeading}" reference section into an on-demand SKILL.md body or references/ file, keeping only trigger rules resident.`,
        });
        addSavingsRange(savingsRangesByLabel, pd.label, {
          startLine: sec.startLine,
          endLine: sec.endLine,
        });
      }
    }
  }

  lazyLoadCandidates.sort((a, b) => b.tokens - a.tokens || b.bytes - a.bytes);

  // 3. Conservative deduplicated resident token savings estimate
  let estimatedResidentSavingsTokens = 0;
  for (const [label, ranges] of savingsRangesByLabel.entries()) {
    const docLines = linesByLabel.get(label);
    if (!docLines || ranges.length === 0) continue;
    const merged = mergeLineRanges(ranges);
    for (const r of merged) {
      const sliceText = docLines.slice(r.startLine, r.endLine + 1).join("\n");
      if (sliceText.trim().length > 0) {
        estimatedResidentSavingsTokens += estimateTokens(sliceText).tokens;
      }
    }
  }

  return {
    section_duplicates: sectionDuplicates,
    lazy_load_candidates: lazyLoadCandidates,
    estimated_resident_savings_tokens: estimatedResidentSavingsTokens,
  };
}

export function buildSectionAuditChecks(
  report: Pick<
    RuleSectionAuditResult,
    "section_duplicates" | "lazy_load_candidates" | "estimated_resident_savings_tokens"
  >,
  locale: SupportedLocale = "en",
): RulesHygieneCheckSummary[] {
  const checks: RulesHygieneCheckSummary[] = [];
  const isZh = locale === "zh";

  if (report.section_duplicates.length > 0) {
    const preview = report.section_duplicates
      .slice(0, 3)
      .map(
        (d) =>
          `${d.primary_label} <-> ${d.duplicate_label} [${d.heading}] (${d.similarity_pct}%, ~${d.estimated_duplicate_tokens} tokens)`,
      )
      .join("; ");
    checks.push({
      id: "rule_section_duplicate",
      severity: "warn",
      title: isZh
        ? `检测到 ${report.section_duplicates.length} 处跨文件重复规则段落`
        : `Detected ${report.section_duplicates.length} cross-file duplicate rule section(s)`,
      detail: isZh
        ? `重复片段预览: ${preview}`
        : `Duplicate sections: ${preview}`,
      fix_hint: isZh
        ? "保留单一权威来源（Single Source of Truth），删除其他规则文件中复制粘贴的相同段落或表格。"
        : "Keep a single source of truth and remove copy-pasted duplicate sections or tables from other rule files.",
    });
  }

  if (report.lazy_load_candidates.length > 0) {
    const preview = report.lazy_load_candidates
      .slice(0, 3)
      .map((c) => `${c.label} [${c.heading}] (${c.reason}, ~${c.tokens} tokens)`)
      .join("; ");
    checks.push({
      id: "rule_lazy_load_candidate",
      severity: "warn",
      title: isZh
        ? `发现 ${report.lazy_load_candidates.length} 处可懒加载下沉的常驻规则片段`
        : `Found ${report.lazy_load_candidates.length} resident rule fragment(s) suitable for lazy loading`,
      detail: isZh
        ? `可下沉候选（预估共可节省 ~${report.estimated_resident_savings_tokens.toLocaleString()} 常驻 tokens）: ${preview}`
        : `Lazy-load candidates (est. ~${report.estimated_resident_savings_tokens.toLocaleString()} resident tokens saveable): ${preview}`,
      fix_hint: isZh
        ? "将大代码块、大型表格与排查/示例/参考手册拆分至按需加载的 SKILL.md 或 references/，常驻规则仅保留路由指引。"
        : "Move large code blocks, tables, and reference/troubleshooting manuals into on-demand SKILL.md or references/ files.",
    });
  }

  return checks;
}
