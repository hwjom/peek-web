import { exec, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import type { EditorId, EditorPresetInfo, OpenEditorResult } from '@peek/protocol';
import { EDITOR_IDS } from '@peek/protocol';
import type { PeekConfig } from './config.js';
import { saveConfig } from './config.js';

const LAUNCH_TIMEOUT_MS = 10_000;

interface EditorPreset {
  id: Exclude<EditorId, 'custom'>;
  label: string;
  /** PATH 中的 CLI 名 */
  cliNames: string[];
  /** macOS 应用包内 CLI / 启动器的常见绝对路径（相对 home 的部分自动展开） */
  appPaths: string[];
  /** VS Code 系统一 -g file:line:column；WebStorm 用 --line/--column。projectRoot 用于定位到正确项目窗口 */
  buildArgs: (file: string, line: number, column: number, projectRoot: string | null) => string[];
}

function vscodeFamilyArgs(file: string, line: number, column: number, projectRoot: string | null): string[] {
  // 带上项目根：已打开则聚焦对应窗口，未打开则开该项目，避免文件落进别的窗口当散文件
  const goto = ['-g', `${file}:${line}:${column}`];
  return projectRoot ? [projectRoot, ...goto] : goto;
}

/** VS Code 系应用包的 CLI 固定在 Contents/Resources/app/bin/<name> */
function vscodeFamilyAppPaths(appName: string, cli: string): string[] {
  const rel = `${appName}.app/Contents/Resources/app/bin/${cli}`;
  return [`/Applications/${rel}`, join(homedir(), 'Applications', rel)];
}

const PRESETS: EditorPreset[] = [
  {
    id: 'vscode',
    label: 'VS Code',
    cliNames: ['code'],
    appPaths: vscodeFamilyAppPaths('Visual Studio Code', 'code'),
    buildArgs: vscodeFamilyArgs,
  },
  {
    id: 'cursor',
    label: 'Cursor',
    cliNames: ['cursor'],
    appPaths: vscodeFamilyAppPaths('Cursor', 'cursor'),
    buildArgs: vscodeFamilyArgs,
  },
  {
    id: 'qoder',
    label: 'Qoder',
    cliNames: ['qoder'],
    appPaths: vscodeFamilyAppPaths('Qoder', 'qoder'),
    buildArgs: vscodeFamilyArgs,
  },
  {
    id: 'trae',
    label: 'Trae',
    cliNames: ['trae'],
    appPaths: [
      ...vscodeFamilyAppPaths('Trae', 'trae'),
      ...vscodeFamilyAppPaths('Trae CN', 'trae'),
    ],
    buildArgs: vscodeFamilyArgs,
  },
  {
    id: 'webstorm',
    label: 'WebStorm',
    cliNames: ['webstorm'],
    appPaths: [
      '/Applications/WebStorm.app/Contents/MacOS/webstorm',
      join(homedir(), 'Applications/WebStorm.app/Contents/MacOS/webstorm'),
      // JetBrains Toolbox 生成的 shell 启动器
      join(homedir(), 'Library/Application Support/JetBrains/Toolbox/scripts/webstorm'),
    ],
    // 项目根不并入本条命令：实测「目录+文件」一次传入时，WebStorm 会把文件所在目录（src）
    // 误建成项目（出现 src/.idea）。项目打开由 launchEditor 先行单独执行，这里只传文件+行列。
    buildArgs: (file, line, column) => ['--line', String(line), '--column', String(column), file],
  },
];

/** GUI 进程 PATH 可能不含用户 shell 的增量目录，探测时补齐常见安装位置 */
const EXTRA_BIN_DIRS = ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local/bin')];

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 解析预设的可执行入口：先 PATH，再应用包内固定路径；找不到返回 null */
export function resolveEditorBinary(id: Exclude<EditorId, 'custom'>): string | null {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) return null;
  const dirs = [...(process.env.PATH ?? '').split(':'), ...EXTRA_BIN_DIRS].filter(Boolean);
  for (const name of preset.cliNames) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (existsSync(candidate) && isExecutable(candidate)) return candidate;
    }
  }
  for (const p of preset.appPaths) {
    if (existsSync(p) && isExecutable(p)) return p;
  }
  return null;
}

/** 各编辑器在本机的可用性（popup 下拉与 editor_set 展示用） */
export function detectEditors(): EditorPresetInfo[] {
  const list: EditorPresetInfo[] = PRESETS.map((p) => {
    const resolved = resolveEditorBinary(p.id);
    return { id: p.id, label: p.label, available: resolved !== null, resolvedPath: resolved };
  });
  list.push({ id: 'custom', label: '自定义命令', available: true, resolvedPath: null });
  return list;
}

export function isEditorId(v: unknown): v is EditorId {
  return typeof v === 'string' && (EDITOR_IDS as string[]).includes(v);
}

/** 软链/相对段归一化，避免编辑器把同一文件识别成两个路径 */
function normalizePath(abs: string): string {
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function quoteDisplay(s: string): string {
  return /[\s"'$]/.test(s) ? `"${s}"` : s;
}

/**
 * WebStorm 第一步：单独传项目根目录，打开/聚焦该项目。
 * IDE 已在运行时启动器转发参数后很快退出；冷启动时进程驻留（它就是 IDE），
 * 只能按固定延时等它就绪。返回后再发第二条「文件+行列」命令，文件即归属该项目。
 */
const PROJECT_EXIT_WAIT_MS = 3_000;
const PROJECT_SETTLE_DELAY_MS = 500;
const PROJECT_COLD_START_DELAY_MS = 8_000;

function openProjectFirst(binary: string, projectRoot: string): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(binary, [projectRoot], { stdio: 'ignore' });
    let done = false;
    const finish = (delayMs: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.unref();
      setTimeout(resolve, delayMs);
    };
    const timer = setTimeout(() => finish(PROJECT_COLD_START_DELAY_MS), PROJECT_EXIT_WAIT_MS);
    child.on('exit', () => finish(PROJECT_SETTLE_DELAY_MS));
    child.on('error', () => finish(0));
  });
}

/**
 * 打开编辑器到指定行列。
 * 预设走 spawn（无 shell，路径含空格/特殊字符安全）；custom 沿用命令模板 + exec。
 * CLI 退出码 0 视为成功；超时仍在运行视为已拉起（部分 GUI 启动器不退出）。
 */
export async function launchEditor(opts: {
  editor: EditorId;
  customCommand: string;
  absolutePath: string;
  line: number;
  column: number | null;
  /** 文件所属项目根目录；用于让编辑器定位到正确的项目窗口 */
  projectRoot?: string | null;
}): Promise<OpenEditorResult> {
  const file = normalizePath(opts.absolutePath);
  const projectRoot = opts.projectRoot ? normalizePath(opts.projectRoot) : null;
  const line = Math.max(1, opts.line);
  const column = Math.max(1, opts.column ?? 1);

  if (opts.editor === 'custom') {
    const command = opts.customCommand
      .replaceAll('{file}', file)
      .replaceAll('{line}', String(line))
      .replaceAll('{column}', String(column));
    return new Promise((resolve) => {
      exec(command, { timeout: LAUNCH_TIMEOUT_MS }, (error) => {
        resolve({
          launched: !error,
          editor: 'custom',
          command,
          absolutePath: file,
          error: error ? error.message : null,
        });
      });
    });
  }

  const preset = PRESETS.find((p) => p.id === opts.editor)!;
  const binary = resolveEditorBinary(preset.id);
  const args = preset.buildArgs(file, line, column, projectRoot);
  const binName = binary ?? preset.cliNames[0];
  const projectStep =
    preset.id === 'webstorm' && projectRoot ? `${binName} ${quoteDisplay(projectRoot)} && ` : '';
  const display = projectStep + [binName, ...args.map(quoteDisplay)].join(' ');
  if (!binary) {
    return Promise.resolve({
      launched: false,
      editor: preset.id,
      command: display,
      absolutePath: file,
      error:
        `未找到 ${preset.label} 的可执行入口。请在编辑器里执行 "Shell Command: Install ... command in PATH"，` +
        '或改用 custom 自定义命令模板。',
    });
  }

  // WebStorm：先单独打开/聚焦项目，再发文件命令，避免文件被当成散文件（LightEdit/src 误建项目）
  if (preset.id === 'webstorm' && projectRoot) {
    await openProjectFirst(binary, projectRoot);
  }

  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = '';
    const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const finish = (r: Omit<OpenEditorResult, 'editor' | 'command' | 'absolutePath'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, editor: preset.id, command: display, absolutePath: file });
    };
    const timer = setTimeout(() => {
      // 启动器仍驻留：进程已成功创建，按已拉起处理并放行退出
      child.unref();
      finish({ launched: true, error: null });
    }, LAUNCH_TIMEOUT_MS);
    child.stderr?.on('data', (c: Buffer) => {
      stderrTail = (stderrTail + c.toString('utf8')).slice(-500);
    });
    child.on('error', (e) => finish({ launched: false, error: e.message }));
    child.on('exit', (code) => {
      finish(
        code === 0
          ? { launched: true, error: null }
          : { launched: false, error: `退出码 ${code}${stderrTail ? `：${stderrTail.trim()}` : ''}` },
      );
    });
  });
}

export interface WorkspaceResolution {
  absolutePath: string | null;
  workspaceRoot: string | null;
  warning: string | null;
  /** 归属应用：安装式即传入 appId；注入式按路径匹配/推断得出 */
  appId: string | null;
}

/**
 * 解析源码路径到工作区。
 * - 相对路径（安装式适配器）：按 appId 查已注册工作区，行为与旧版一致。
 * - 绝对路径（注入式适配器，方案 D）：与已注册工作区最长前缀匹配；
 *   未命中时向上找最近的 package.json 推断项目根，自动登记并带可纠正警告。
 */
export function resolveWorkspacePath(
  config: PeekConfig,
  appId: string | null,
  filePath: string,
): WorkspaceResolution {
  if (isAbsolute(filePath)) {
    return resolveAbsolutePath(config, filePath);
  }
  if (!appId) {
    return { absolutePath: null, workspaceRoot: null, warning: '适配器未声明 appId，无法解析工作区', appId: null };
  }
  const root = config.workspaces[appId];
  if (!root) {
    return {
      absolutePath: null,
      workspaceRoot: null,
      warning: `工作区 ${appId} 未注册，先调用 workspace_register { appId: "${appId}", rootDir: 项目根目录 }`,
      appId,
    };
  }
  const abs = join(root, filePath);
  if (!existsSync(abs)) {
    return {
      absolutePath: abs,
      workspaceRoot: root,
      warning: `文件不存在于工作区: ${abs}（代码可能已改动，行号或有漂移）`,
      appId,
    };
  }
  return { absolutePath: abs, workspaceRoot: root, warning: null, appId };
}

/** 注入式绝对路径归属：最长前缀匹配 -> package.json 自动发现（带警告可纠正） */
function resolveAbsolutePath(config: PeekConfig, filePath: string): WorkspaceResolution {
  if (filePath.includes(`${sep}node_modules${sep}`)) {
    return {
      absolutePath: null,
      workspaceRoot: null,
      warning: '文件位于 node_modules，不属于业务源码，不做归属',
      appId: null,
    };
  }
  let best: { id: string; root: string } | null = null;
  for (const [id, root] of Object.entries(config.workspaces)) {
    const prefix = root.endsWith('/') ? root : `${root}/`;
    if (filePath.startsWith(prefix) && (!best || root.length > best.root.length)) {
      best = { id, root };
    }
  }
  if (best) {
    return {
      absolutePath: filePath,
      workspaceRoot: best.root,
      warning: existsSync(filePath) ? null : `文件不存在: ${filePath}（代码可能已改动，行号或有漂移）`,
      appId: best.id,
    };
  }
  // 自动发现：从文件所在目录向上找最近的 package.json
  let dir = dirname(filePath);
  for (;;) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      let name: unknown = null;
      try {
        name = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown }).name;
      } catch { /* 损坏的 package.json 按目录名兜底 */ }
      const id = typeof name === 'string' && name ? name : (dir.split(sep).pop() ?? dir);
      config.workspaces[id] = dir;
      saveConfig(config);
      return {
        absolutePath: filePath,
        workspaceRoot: dir,
        warning: `工作区未注册，已按 package.json 推断项目根 ${dir} 并登记为 ${id}；如不正确请用 workspace_register 纠正`,
        appId: id,
      };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {
    absolutePath: existsSync(filePath) ? filePath : null,
    workspaceRoot: null,
    warning: '向上未找到 package.json，无法推断项目根；请用 workspace_register 注册后重试',
    appId: null,
  };
}