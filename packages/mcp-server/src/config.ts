import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from '@peek/protocol';

export interface PeekConfig {
  port: number;
  artifactsDir: string;
  /** appId -> 项目根目录绝对路径（workspace_register 写入） */
  workspaces: Record<string, string>;
  /** 编辑器打开命令模板，占位符 {file} {line} {column} */
  editorCommand: string;
}

const CONFIG_DIR = join(homedir(), '.peek-web');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

export const DEFAULT_EDITOR_COMMAND = 'code -g "{file}:{line}:{column}"';

/** 本机单用户工具：无身份校验，仅监听 127.0.0.1。配置存端口、产物目录、工作区与编辑器命令。 */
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
    workspaces: (raw.workspaces as Record<string, string>) ?? {},
    editorCommand: (raw.editorCommand as string) || DEFAULT_EDITOR_COMMAND,
  };
  if (process.env.PEEK_PORT) config.port = Number(process.env.PEEK_PORT);
  saveConfig(config);
  mkdirSync(config.artifactsDir, { recursive: true });
  return config;
}

export function saveConfig(config: PeekConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export const CONFIG_FILE_PATH = CONFIG_PATH;