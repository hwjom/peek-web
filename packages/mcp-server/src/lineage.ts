/**
 * 元素数据血缘（Trace Lens）：元素渲染文本 -> 抓包 JSON 叶子值匹配。
 * 只做证据匹配与打分，不做猜测：无匹配返回空，正文不可得逐项标注。
 */
import type { NetworkRequestSummary } from '@peek/protocol';

/** 从元素文本提取出的候选值 */
export interface ValueCandidate {
  /** 原始片段（元素文本中的样子，如 "¥ 8,240"） */
  raw: string;
  /** 归一化文本（折叠空白后的整段文本或数字原文） */
  normalized: string;
  /** 解析出的数值（去掉货币符/千分位/百分号后的显示值）；非数字为 null */
  numeric: number | null;
  kind: 'text' | 'number' | 'currency' | 'percent';
}

export type LineageMatchType = 'EXACT_STRING' | 'FORMATTED_NUMBER' | 'PLAIN_NUMBER';

export interface LineageMatch {
  requestId: string;
  url: string;
  method: string;
  status: number | null;
  /** JSON 叶子路径，如 $.data.total / $.list[0].amount */
  jsonPath: string;
  leafValue: string | number | boolean;
  matchType: LineageMatchType;
  /** 命中的候选值 raw */
  candidate: string;
  /** 置信度分（越高越可信，仅用于排序，不代表概率） */
  score: number;
}

export interface LineageSkipped {
  requestId: string;
  url: string;
  reason: string;
}

const MAX_TEXT_CANDIDATE_CHARS = 120;
const MAX_CANDIDATES = 12;
const MAX_LEAVES_PER_BODY = 20_000;
const MAX_BODY_CHARS = 2_000_000;

/** 数字 token：可选货币前缀（¥￥$€）、千分位、小数、百分号 */
const NUMBER_TOKEN = /[¥￥$€]?\s*[-+]?\d[\d,]*(?:\.\d+)?\s*%?/g;

function collapseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** 解析一个数字 token；解析失败返回 null */
function parseNumericToken(raw: string): { numeric: number; kind: ValueCandidate['kind'] } | null {
  const hasCurrency = /[¥￥$€]/.test(raw);
  const hasPercent = raw.includes('%');
  const cleaned = raw.replace(/[¥￥$€,%\s]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '+') return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return { numeric: n, kind: hasPercent ? 'percent' : hasCurrency ? 'currency' : 'number' };
}

/** 整段文本恰好是一个（可带格式的）数字时才解析，避免 "1 2" 被误拼成 12 */
const ANCHORED_NUMBER = /^[¥￥$€]?\s*[-+]?[\d,]+(?:\.\d+)?\s*%?$/;

/**
 * 从元素文本提取候选值：
 * 1. 整段归一化文本（短文本才有区分度，超长跳过）；整段本身是数字时直接带上数值；
 * 2. 文本中的数字 token（货币/千分位/百分数还原为数值）。
 */
export function extractCandidates(text: string): ValueCandidate[] {
  const normalized = collapseWs(text);
  if (!normalized) return [];
  const out: ValueCandidate[] = [];
  const seen = new Set<string>();

  if (normalized.length >= 2 && normalized.length <= MAX_TEXT_CANDIDATE_CHARS) {
    const whole = ANCHORED_NUMBER.test(normalized) ? parseNumericToken(normalized) : null;
    out.push({
      raw: normalized,
      normalized,
      numeric: whole ? whole.numeric : null,
      kind: whole ? whole.kind : 'text',
    });
    seen.add(normalized);
  }

  const tokens = normalized.match(NUMBER_TOKEN) ?? [];
  for (const tokenRaw of tokens) {
    const raw = collapseWs(tokenRaw);
    // 纯文本候选已覆盖整段时，单个裸数字 token 与整段相同则跳过
    if (seen.has(raw)) continue;
    const parsed = parseNumericToken(raw);
    if (!parsed) continue;
    // 无格式痕迹的裸 token 要求至少含一个数字字符（parseNumericToken 已保证）
    seen.add(raw);
    out.push({ raw, normalized: raw, numeric: parsed.numeric, kind: parsed.kind });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/** 字符串叶子若本身是格式化数字（"8,240" / "¥8,240" / "12.5%"），解析其数值 */
function parseStringLeaf(s: string): number | null {
  const t = s.trim();
  if (!t || t.length > 40) return null;
  if (!/^[¥￥$€]?\s*[-+]?[\d,]+(?:\.\d+)?\s*%?$/.test(t)) return null;
  const parsed = parseNumericToken(t);
  return parsed ? parsed.numeric : null;
}

function numEq(a: number, b: number): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) / scale < 1e-9;
}

/** 遍历 JSON 的全部原始类型叶子，回调 (path, value) */
export function walkLeaves(
  root: unknown,
  visit: (path: string, value: string | number | boolean) => void,
): void {
  let count = 0;
  const stack: Array<{ node: unknown; path: string }> = [{ node: root, path: '$' }];
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    if (node === null || node === undefined) continue;
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
      if (++count > MAX_LEAVES_PER_BODY) return;
      visit(path, node);
      continue;
    }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        stack.push({ node: node[i], path: `${path}[${i}]` });
      }
      continue;
    }
    if (typeof node === 'object') {
      const keys = Object.keys(node as Record<string, unknown>);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i];
        const seg = /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`;
        stack.push({ node: (node as Record<string, unknown>)[k], path: `${path}${seg}` });
      }
    }
  }
}

/** 打分：字符串精确 > 格式化数字 > 裸数字；长文本/复杂格式/大数值更有区分度 */
function scoreMatch(
  matchType: LineageMatchType,
  candidate: ValueCandidate,
  leaf: string | number | boolean,
  req: NetworkRequestSummary,
): number {
  let score: number;
  if (matchType === 'EXACT_STRING') {
    score = 100 + Math.min(candidate.normalized.length, 40);
  } else if (matchType === 'FORMATTED_NUMBER') {
    score = 80;
    if (candidate.raw.includes(',')) score += 5;
    if (candidate.kind === 'currency') score += 5;
    if (candidate.kind === 'percent') score += 5;
  } else {
    const n = typeof leaf === 'number' ? leaf : Number(leaf);
    // 小整数（0/1/2…）在任何响应里都大量出现，区分度极低
    score = Number.isFinite(n) && Math.abs(n) < 10 ? 10 : 40;
    if (Number.isFinite(n) && !Number.isInteger(n)) score += 5;
  }
  if (req.resourceType === 'XHR' || req.resourceType === 'Fetch') score += 5;
  return score;
}

/** 在单个响应 JSON 中匹配全部候选值 */
export function matchBody(
  bodyJson: unknown,
  candidates: ValueCandidate[],
  req: NetworkRequestSummary,
): LineageMatch[] {
  const matches: LineageMatch[] = [];
  walkLeaves(bodyJson, (path, leaf) => {
    for (const c of candidates) {
      let matchType: LineageMatchType | null = null;
      if (typeof leaf === 'string') {
        if (c.kind === 'text' && collapseWs(leaf) === c.normalized) {
          matchType = 'EXACT_STRING';
        } else if (c.numeric !== null) {
          const leafNum = parseStringLeaf(leaf);
          if (leafNum !== null && numEq(leafNum, c.numeric)) {
            matchType = 'FORMATTED_NUMBER';
          }
        }
      } else if (typeof leaf === 'number' && c.numeric !== null && numEq(leaf, c.numeric)) {
        matchType = c.kind === 'number' ? 'PLAIN_NUMBER' : 'FORMATTED_NUMBER';
      }
      if (matchType) {
        matches.push({
          requestId: req.requestId,
          url: req.url,
          method: req.method,
          status: req.status,
          jsonPath: path,
          leafValue: leaf,
          matchType,
          candidate: c.raw,
          score: scoreMatch(matchType, c, leaf, req),
        });
      }
    }
  });
  return matches;
}

/** 该请求是否值得拉正文做匹配（JSON 响应或 XHR/Fetch） */
export function isMatchableRequest(req: NetworkRequestSummary): boolean {
  if (req.error) return false;
  const mime = (req.mimeType ?? '').toLowerCase();
  if (mime.includes('json')) return true;
  return req.resourceType === 'XHR' || req.resourceType === 'Fetch';
}

/** 解析响应正文为 JSON；非 JSON 或超限返回 null */
export function parseBodyJson(body: string | null | undefined): unknown | null {
  if (!body || body.length > MAX_BODY_CHARS) return null;
  const t = body.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/**
 * 同一接口重复请求会产生重复命中：按 method+url+jsonPath+leafValue 去重，
 * 保留最新请求（调用方按时间倒序传入）。
 */
export function dedupeMatches(matches: LineageMatch[]): LineageMatch[] {
  const seen = new Set<string>();
  const out: LineageMatch[] = [];
  for (const m of matches) {
    const key = `${m.method} ${m.url} ${m.jsonPath} ${String(m.leafValue)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}