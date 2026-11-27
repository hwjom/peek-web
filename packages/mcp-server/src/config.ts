import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from '@peek/protocol';

export interface PeekConfig {
  token: string;
  port: number;
  artifactsDir: string;
}

const CONFIG_DIR = join(homedir(), '.peek-web');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

/** 首次运行生成配对令牌；之后复用。令牌只存本机。 */
export function loadOrCreateConfig(): PeekConfig {
  mkdirSync(CONFIG_DIR, { recursive: true });
  let config: PeekConfig;
  if (existsSync(CONFIG_PATH)) {
    config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as PeekConfig;
  } else {
    config = {
      token: randomBytes(24).toString('base64url'),
      port: DEFAULT_PORT,
      artifactsDir: join(CONFIG_DIR, 'artifacts'),
    };
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
  }
  if (process.env.PEEK_PORT) config.port = Number(process.env.PEEK_PORT);
  mkdirSync(config.artifactsDir, { recursive: true });
  return config;
}

export const CONFIG_FILE_PATH = CONFIG_PATH;