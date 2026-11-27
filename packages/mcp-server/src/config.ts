import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from '@peek/protocol';

export interface PeekConfig {
  port: number;
  artifactsDir: string;
}

const CONFIG_DIR = join(homedir(), '.peek-web');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

/** 本机单用户工具：无身份校验，仅监听 127.0.0.1。配置只存端口与产物目录。 */
export function loadOrCreateConfig(): PeekConfig {
  mkdirSync(CONFIG_DIR, { recursive: true });
  let raw: Record<string, unknown> = {};
  if (existsSync(CONFIG_PATH)) {
    raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Record<string, unknown>;
  }
  // 清理历史版本遗留的配对令牌字段
  delete raw.token;
  const config: PeekConfig = {
    port: (raw.port as number) || DEFAULT_PORT,
    artifactsDir: (raw.artifactsDir as string) || join(CONFIG_DIR, 'artifacts'),
  };
  if (process.env.PEEK_PORT) config.port = Number(process.env.PEEK_PORT);
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
  mkdirSync(config.artifactsDir, { recursive: true });
  return config;
}

export const CONFIG_FILE_PATH = CONFIG_PATH;