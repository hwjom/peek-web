import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ArtifactRef, ImageItem } from '@peek/protocol';
import type { Bridge } from './bridge.js';

const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

export function saveArtifact(
  artifactsDir: string,
  name: string,
  content: Buffer | string,
  mimeType: string,
): ArtifactRef {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const path = join(artifactsDir, name);
  writeFileSync(path, buf);
  return { path, mimeType, bytes: buf.byteLength };
}

function extFromMime(mime: string | null, url: string): string {
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg',
    'image/bmp': 'bmp',
    'image/x-icon': 'ico',
  };
  if (mime && map[mime]) return map[mime];
  const m = url.split('?')[0].match(/\.([a-zA-Z0-9]{2,5})$/);
  return m ? m[1].toLowerCase() : 'img';
}

export interface ExportItemResult {
  imageId: string;
  url: string;
  success: boolean;
  filePath?: string;
  bytes?: number;
  reason?: string;
}

/** 下载单张图片：http(s) 服务端直取；data: 解码；blob: 走扩展浏览器上下文。 */
async function fetchImageBytes(
  item: ImageItem,
  bridge: Bridge,
  tabId: number | null,
): Promise<{ bytes: Buffer; mimeType: string | null }> {
  const url = item.finalUrl || item.originalUrl;
  if (url.startsWith('data:')) {
    const m = url.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
    if (!m) throw new Error('无效的 data URL');
    const bytes = m[2]
      ? Buffer.from(m[3], 'base64')
      : Buffer.from(decodeURIComponent(m[3]), 'utf8');
    return { bytes, mimeType: m[1] || null };
  }
  if (url.startsWith('blob:')) {
    if (tabId === null) throw new Error('blob 图片需要指定 tabId');
    const r = await bridge.sendCommand('fetch_blob', { tabId, url });
    if (!r.ok || !r.data) throw new Error(r.error?.message ?? '浏览器内读取失败');
    const d = r.data as { base64: string; mimeType: string | null };
    return { bytes: Buffer.from(d.base64, 'base64'), mimeType: d.mimeType };
  }
  if (!/^https?:\/\//.test(url)) throw new Error(`不支持的协议: ${url.slice(0, 30)}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        referer: item.pageUrl || url,
      },
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}（可能需要登录态，见 README 限制说明）`);
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      bytes,
      mimeType: res.headers.get('content-type')?.split(';')[0] ?? item.mimeType,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function exportImages(opts: {
  items: ImageItem[];
  directory: string;
  overwrite: boolean;
  maxFiles: number;
  bridge: Bridge;
  tabId: number | null;
}): Promise<{ results: ExportItemResult[]; manifestPath: string }> {
  const directory = resolve(opts.directory);
  mkdirSync(directory, { recursive: true });
  const results: ExportItemResult[] = [];
  const seenHashes = new Set<string>();
  const targets = opts.items.slice(0, opts.maxFiles);

  for (let i = 0; i < targets.length; i++) {
    const item = targets[i];
    const url = item.finalUrl || item.originalUrl;
    try {
      const { bytes, mimeType } = await fetchImageBytes(item, opts.bridge, opts.tabId);
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('超过单图 30MB 上限');
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (seenHashes.has(hash)) {
        results.push({ imageId: item.imageId, url, success: true, reason: 'duplicate-content-skipped' });
        continue;
      }
      seenHashes.add(hash);
      const name = `${String(i + 1).padStart(3, '0')}-${hash.slice(0, 8)}.${extFromMime(mimeType, url)}`;
      const filePath = join(directory, name);
      if (existsSync(filePath) && !opts.overwrite) {
        results.push({ imageId: item.imageId, url, success: true, filePath, bytes: bytes.byteLength, reason: 'exists-skipped' });
        continue;
      }
      writeFileSync(filePath, bytes);
      results.push({ imageId: item.imageId, url, success: true, filePath, bytes: bytes.byteLength });
    } catch (e) {
      results.push({
        imageId: item.imageId,
        url,
        success: false,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const manifestPath = join(directory, 'manifest.json');
  writeFileSync(
    manifestPath,
    JSON.stringify(
      { exportedAt: new Date().toISOString(), total: targets.length, results },
      null,
      2,
    ),
  );
  return { results, manifestPath };
}