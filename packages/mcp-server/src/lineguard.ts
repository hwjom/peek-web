/**
 * 注入式定位的行号兜底（方案 D §3.3）
 *
 * 注入式没有前置插件校准，_debugSource 行号是「babel 处理时那份代码」的行号：
 *   - 纯 babel JSX 管线：与磁盘一致（实测 0 漂移）；
 *   - Vite plugin-react 裸跑：react-refresh 前导码整体 +19 行（实测）；
 *   - ts-loader→babel：tsc 剥多行类型压缩行数，-32~-42 且不均匀（实测）。
 *
 * 校正策略（按优先级）：
 *   1. sourcemap 反查：拉 dev server 的转换产物与内联 sourcemap，
 *      找到 `lineNumber: N` 字面量在产物中的位置，经 mappings 映回原始磁盘行列。
 *      Vite 按模块路径直取；Webpack eval-source-map 扫 bundle 内的 eval 模块。
 *   2. 磁盘校验：目标行含 JSX 开标签则视为可信（零漂移管线兜底）。
 *   3. 如实降级：校正不了带「行号可能漂移」警告返回，不猜测。
 *
 * 仅注入式（绝对路径）走本模块；安装式行号已前置固化，不经过这里。
 */
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

export interface LineCorrection {
  line: number;
  column: number | null;
  corrected: boolean;
  method: 'sourcemap' | 'disk-verified' | 'uncorrected';
  reportedLine: number;
  warning: string | null;
}

/** sourcemap 映回的位置；lineText/sourceLines 用于内容锚定（map 的「源码」可能是剥类型后的中间产物） */
interface MappedPosition {
  line: number;
  column: number;
  lineText: string | null;
  sourceLines: string[] | null;
}

const FETCH_TIMEOUT_MS = 4000;
const MAX_BUNDLES = 6;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

async function fetchText(url: string): Promise<string | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const text = await res.text();
    return text.length <= MAX_BODY_BYTES ? text : null;
  } catch {
    return null;
  }
}

// ---------------- sourcemap VLQ 解码 ----------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

interface Segment {
  genCol: number;
  srcIdx: number;
  origLine: number;
  origCol: number;
}

/** 解码 mappings 为「生成行(0基) -> 段列表」；段内 genCol 升序 */
function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  for (const lineStr of mappings.split(';')) {
    const segs: Segment[] = [];
    let genCol = 0;
    if (lineStr) {
      for (const segStr of lineStr.split(',')) {
        if (!segStr) continue;
        const fields: number[] = [];
        let shift = 0;
        let value = 0;
        for (const ch of segStr) {
          const digit = B64.indexOf(ch);
          if (digit < 0) break;
          value += (digit & 31) << shift;
          if (digit & 32) {
            shift += 5;
          } else {
            const negate = value & 1;
            value >>= 1;
            fields.push(negate ? -value : value);
            shift = 0;
            value = 0;
          }
        }
        if (fields.length < 4) continue;
        genCol += fields[0];
        srcIdx += fields[1];
        origLine += fields[2];
        origCol += fields[3];
        segs.push({ genCol, srcIdx, origLine, origCol });
      }
    }
    lines.push(segs);
  }
  return lines;
}

/** 生成位置 -> 原始位置：取该行最后一个 genCol <= 查询列的段；该行无段则向上找 */
function originalPosition(
  lines: Segment[][], genLine: number, genCol: number,
): { line: number; column: number } | null {
  for (let l = genLine; l >= 0; l--) {
    const segs = lines[l];
    if (!segs?.length) continue;
    let picked: Segment | null = null;
    for (const s of segs) {
      if (l === genLine && s.genCol > genCol) break;
      picked = s;
    }
    if (picked) return { line: picked.origLine + 1, column: picked.origCol + 1 };
  }
  return null;
}

// ---------------- 转换产物获取 ----------------

interface RawSourceMap {
  mappings: string;
  sources: string[];
  sourcesContent?: string[];
}

function extractInlineMap(code: string): RawSourceMap | null {
  const m = code.match(/sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)/);
  if (!m) return null;
  try {
    const json = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as RawSourceMap;
    return json?.mappings ? json : null;
  } catch {
    return null;
  }
}

/** webpack eval 字符串反转义（不执行代码） */
function unescapeEval(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, g: string) => {
    if (g[0] === 'u') return String.fromCharCode(parseInt(g.slice(1), 16));
    if (g[0] === 'x') return String.fromCharCode(parseInt(g.slice(1), 16));
    switch (g) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'v': return '\v';
      case '0': return '\0';
      default: return g;
    }
  });
}

/**
 * 找包含 lineNumber 字面量的最内层 jsxDEV 调用起点（__source 是该调用的直接参数）。
 * 括号配平跳过引号字符串；JSX 文本里的裸括号可能干扰，结果由调用方做 JSX 开标签校验兜底。
 */
function findOwnerCallStart(code: string, literalIdx: number): number | null {
  // 兼容两种形态：直接 jsxDEV( 与 webpack 的 (0, module.jsxDEV)(
  const re = /\bjsxDEV\w*\)?\s*\(/g;
  let owner: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) && m.index < literalIdx) {
    let depth = 0;
    let quote: string | null = null;
    let end = -1;
    for (let i = m.index + m[0].length - 1; i < code.length; i++) {
      const ch = code[i];
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end > literalIdx) owner = m.index;
  }
  return owner;
}

/** 在产物代码中定位 lineNumber 字面量（babel 可能拆成多行），经 sourcemap 映回「原始」行列与该行内容 */
function mapReportedToOriginal(
  code: string, map: RawSourceMap, line: number, column: number | null,
): MappedPosition | null {
  const needles = [`lineNumber: ${line}`, `lineNumber:${line}`];
  let idx = -1;
  let fallback = -1;
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const i = code.indexOf(needle, from);
      if (i < 0) break;
      if (fallback < 0) fallback = i;
      // 同行号可能对应多个元素（列不同）：优先取 columnNumber 匹配的那处
      if (column == null || code.slice(i, i + 80).includes(`columnNumber: ${column}`) ||
          code.slice(i, i + 80).includes(`columnNumber:${column}`)) {
        idx = i;
        break;
      }
      from = i + needle.length;
    }
    if (idx >= 0) break;
  }
  if (idx < 0) idx = fallback;
  if (idx < 0) return null;

  const toGen = (pos: number): { genLine: number; genCol: number } => {
    const before = code.slice(0, pos);
    return {
      genLine: (before.match(/\n/g) ?? []).length,
      genCol: pos - (before.lastIndexOf('\n') + 1),
    };
  };
  const decoded = decodeMappings(map.mappings);
  const content = map.sourcesContent?.[0];
  const sourceLines = content ? content.split('\n') : null;
  const pack = (p: { line: number; column: number }): MappedPosition => ({
    ...p,
    lineText: sourceLines ? (sourceLines[p.line - 1] ?? null) : null,
    sourceLines,
  });

  // 优先：__source 所属 jsxDEV 调用起点 -> 元素开标签位置（多子节点元素也稳）
  const owner = findOwnerCallStart(code, idx);
  if (owner != null) {
    const g = toGen(owner);
    const p = originalPosition(decoded, g.genLine, g.genCol);
    if (p && /<[A-Za-z]/.test(sourceLines?.[p.line - 1] ?? '')) return pack(p);
  }
  // 兜底：字面量位置前向查（单子节点元素可用）
  const g = toGen(idx);
  const p = originalPosition(decoded, g.genLine, g.genCol);
  return p ? pack(p) : null;
}

/** Vite 形态：dev server 按模块路径直接服务转换产物 */
async function tryViteModule(
  origin: string, relPath: string, absolutePath: string, line: number, column: number | null,
): Promise<MappedPosition | null> {
  const code = await fetchText(`${origin}/${relPath}`);
  if (!code || !code.includes(absolutePath)) return null;
  const map = extractInlineMap(code);
  if (!map) return null;
  return mapReportedToOriginal(code, map, line, column);
}

/** Webpack 形态：扫页面脚本 bundle 里包含该文件的 eval 模块（eval-source-map） */
async function tryWebpackBundles(
  origin: string, pageUrl: string, absolutePath: string, line: number, column: number | null,
): Promise<MappedPosition | null> {
  const html = await fetchText(pageUrl);
  if (!html) return null;
  const srcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)]
    .map((m) => m[1])
    .filter((s) => !s.startsWith('data:'))
    .slice(0, MAX_BUNDLES);
  for (const src of srcs) {
    const url = src.startsWith('http') ? src : `${origin}${src.startsWith('/') ? '' : '/'}${src}`;
    if (!url.startsWith(origin)) continue;
    const bundle = await fetchText(url);
    if (!bundle || !bundle.includes(absolutePath)) continue;
    for (const m of bundle.matchAll(/eval\("((?:[^"\\]|\\.)*)"\)/g)) {
      if (!m[1].includes(absolutePath)) continue;
      const code = unescapeEval(m[1]);
      const map = extractInlineMap(code);
      if (!map) continue;
      const pos = mapReportedToOriginal(code, map, line, column);
      if (pos) return pos;
    }
  }
  return null;
}

/**
 * 内容锚定：map 的「源码」未必是磁盘原文（如 ts-loader 未出 map 时 babel 把剥类型后的
 * 代码当源码，且 tsc 会把多行 JSX 压成一行），行号不可信但 JSX 片段内容与磁盘一致。
 * 用映回行的内容在磁盘定位真实行号：逐字相等或后缀包含（压行场景）；
 * 多处命中时用 ±2 行上下文打分消歧。锚定失败返回 null，交由磁盘校验兜底。
 */
function anchorToDisk(
  diskLines: string[], pos: MappedPosition, reportedLine: number, reportedColumn: number | null,
): { line: number; column: number; ambiguous: boolean } | null {
  const mapLine = pos.lineText ?? '';
  const mapTrim = mapLine.trim();
  if (!mapTrim) return null;

  /** 磁盘行与 map 行的内容关系：相等 / map 行压掉了磁盘行的前缀 / 反向 */
  const relation = (diskTrim: string): 'equal' | 'map-longer' | 'disk-longer' | null => {
    if (diskTrim.length < 8) return null;
    if (diskTrim === mapTrim) return 'equal';
    if (mapTrim.endsWith(diskTrim)) return 'map-longer';
    if (diskTrim.endsWith(mapTrim)) return 'disk-longer';
    return null;
  };

  /**
   * 列号规则：内容相等时列号未被转换改动，沿用上报列（Vite 前导码只移行不改列）；
   * 压行场景按磁盘行缩进与片段偏移换算。
   */
  const columnFor = (diskLine: string, rel: 'equal' | 'map-longer' | 'disk-longer'): number => {
    const diskIndent = diskLine.length - diskLine.trimStart().length;
    if (rel === 'equal') {
      // 行首即 JSX 开标签：列号就是磁盘缩进+1（转换可能微调列）；否则沿用上报列
      return diskLine.trimStart().startsWith('<') ? diskIndent + 1 : (reportedColumn ?? diskIndent + 1);
    }
    if (rel === 'map-longer') return diskIndent + 1;
    return diskIndent + (diskLine.trim().length - mapTrim.length) + 1;
  };

  const exact = diskLines[pos.line - 1] ?? '';
  if (exact.trim() === mapTrim) {
    return { line: pos.line, column: columnFor(exact, 'equal'), ambiguous: false };
  }
  const candidates: Array<{ line: number; rel: 'equal' | 'map-longer' | 'disk-longer' }> = [];
  diskLines.forEach((l, i) => {
    const rel = relation(l.trim());
    if (rel) candidates.push({ line: i + 1, rel });
  });
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const c = candidates[0];
    return { line: c.line, column: columnFor(diskLines[c.line - 1], c.rel), ambiguous: false };
  }
  const ctx = pos.sourceLines;
  const score = (c: number): number => {
    if (!ctx) return 0;
    let s = 0;
    for (let d = -2; d <= 2; d++) {
      if (d === 0) continue;
      const a = (diskLines[c - 1 + d] ?? '').trim();
      const b = (ctx[pos.line - 1 + d] ?? '').trim();
      if (a && a === b) s += 1;
    }
    return s;
  };
  const ranked = candidates
    .map((c) => ({ ...c, s: score(c.line), dist: Math.abs(c.line - pos.line) }))
    .sort((a, b) => b.s - a.s || a.dist - b.dist);
  const best = ranked[0];
  const tied = ranked.length > 1 && ranked[1].s === best.s && ranked[1].dist === best.dist;
  if (tied) return null;
  return {
    line: best.line,
    column: columnFor(diskLines[best.line - 1], best.rel),
    ambiguous: best.s === 0,
  };
}

/** 磁盘校验兜底：目标行含 JSX 开标签视为可信（零漂移管线） */
function diskVerify(absolutePath: string, line: number, column: number | null): LineCorrection {
  const base: LineCorrection = {
    line, column, corrected: false, method: 'uncorrected', reportedLine: line, warning: null,
  };
  try {
    const lines = readFileSync(absolutePath, 'utf8').split('\n');
    const text = lines[line - 1] ?? '';
    if (/<[A-Za-z]/.test(text)) {
      return { ...base, method: 'disk-verified' };
    }
    return {
      ...base,
      warning: `注入式行号未经校准且目标行不像 JSX（第 ${line} 行），可能漂移；建议核对文件内容`,
    };
  } catch {
    return { ...base, warning: '无法读取磁盘文件校验行号' };
  }
}

/**
 * 注入式行号校正。pageUrl 来自 page_info；workspaceRoot 用于拼 Vite 模块路径。
 * 任何环节失败都如实降级，不阻塞定位结果返回。
 */
export async function correctInjectedLocation(opts: {
  pageUrl: string | null;
  absolutePath: string;
  workspaceRoot: string | null;
  line: number;
  column: number | null;
}): Promise<LineCorrection> {
  const { pageUrl, absolutePath, workspaceRoot, line, column } = opts;
  if (pageUrl && workspaceRoot) {
    let origin: string;
    try {
      origin = new URL(pageUrl).origin;
    } catch {
      return diskVerify(absolutePath, line, column);
    }
    const relPath = relative(workspaceRoot, absolutePath).split('\\').join('/');
    const pos =
      (await tryViteModule(origin, relPath, absolutePath, line, column)) ??
      (await tryWebpackBundles(origin, pageUrl, absolutePath, line, column));
    if (pos) {
      let diskLines: string[] | null = null;
      try {
        diskLines = readFileSync(absolutePath, 'utf8').split('\n');
      } catch { /* 读不到磁盘就只用 map 行号 */ }
      const anchored = diskLines ? anchorToDisk(diskLines, pos, line, column) : null;
      const finalLine = anchored?.line ?? pos.line;
      const finalColumn = anchored?.column ?? pos.column;
      const corrected = finalLine !== line || (column != null && finalColumn !== column);
      const warnings: string[] = [];
      if (corrected) {
        warnings.push(`注入式行号已按 sourcemap${anchored ? '+内容锚定' : ''}校正：${line} -> ${finalLine}（开发管线转换导致漂移）`);
      }
      if (anchored?.ambiguous) {
        warnings.push('磁盘存在多处相同行内容，行号按上下文择近匹配，建议核对');
      }
      return {
        line: finalLine,
        column: finalColumn,
        corrected,
        method: 'sourcemap',
        reportedLine: line,
        warning: warnings.length ? warnings.join('；') : null,
      };
    }
  }
  return diskVerify(absolutePath, line, column);
}