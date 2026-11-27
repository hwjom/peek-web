const $ = (id: string) => document.getElementById(id)!;

const STATE_TEXT: Record<string, string> = {
  connected: '已连接本地 MCP 服务',
  connecting: '连接中…',
  disconnected: '未连接',
};

interface Status {
  state: string;
  port: number;
  enabled: boolean;
  authorizedTabs: number[];
  capturingTabs: number[];
  activeTabId: number | null;
  activeTabAuthorized: boolean;
}

async function refresh(): Promise<void> {
  const s = (await chrome.runtime.sendMessage({ type: 'popup-status' })) as Status;
  $('dot').className = `dot ${s.state}`;
  $('status').className = `status ${s.state}`;
  $('state').textContent = STATE_TEXT[s.state] ?? s.state;
  $('portLabel').textContent = `127.0.0.1:${s.port || 9427}`;
  $('portToggle').textContent = `端口 ${s.port || 9427} ›`;
  ($('port') as HTMLInputElement).value = String(s.port || 9427);
  $('auth').className = `switch${s.activeTabAuthorized ? '' : ' off'}`;
  const meta: string[] = [];
  if (!s.enabled) meta.push('已手动断开');
  if (s.capturingTabs.length) meta.push(`抓包中: ${s.capturingTabs.join(', ')}`);
  $('meta').textContent = meta.join('　|　');
  await refreshEditors();
}

// ---------------- 选取元素（唯一入口，结果卡上再决定 看源码 / 问 AI） ----------------

$('pick').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'popup-pick' }) as {
    ok: boolean; tabId?: number; error?: { message?: string } | null;
  };
  if (r.ok) {
    window.close();
  } else {
    $('meta').textContent = `选取失败：${r.error?.message ?? '无活动标签页或页面受限'}`;
  }
});

// ---------------- 授权 / 快捷键开关 ----------------

$('auth').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'popup-auth-toggle' }) as {
    ok: boolean; authorized?: boolean;
  };
  if (r.ok) {
    $('auth').className = `switch${r.authorized ? '' : ' off'}`;
    $('meta').textContent = r.authorized ? '已授权当前标签页（DOM 操作 / 抓包）' : '已取消当前标签页授权';
  } else {
    $('meta').textContent = '授权失败：无活动标签页';
  }
});

async function refreshHotkeys(): Promise<void> {
  const s = await chrome.storage.local.get('hotkeysEnabled');
  $('hotkeys').className = `switch${s.hotkeysEnabled === false ? ' off' : ''}`;
}
$('hotkeys').addEventListener('click', async () => {
  const s = await chrome.storage.local.get('hotkeysEnabled');
  const next = s.hotkeysEnabled === false;
  await chrome.storage.local.set({ hotkeysEnabled: next });
  $('hotkeys').className = `switch${next ? '' : ' off'}`;
  $('meta').textContent = next ? '键盘快捷键已开启' : '键盘快捷键已关闭（Esc 与模式内按键仍可用）';
});

// ---------------- 连接设置 ----------------

$('portToggle').addEventListener('click', () => {
  $('portEdit').classList.toggle('show');
});

$('save').addEventListener('click', async () => {
  const port = Number(($('port') as HTMLInputElement).value) || 9427;
  await chrome.runtime.sendMessage({ type: 'popup-config', port });
  $('portEdit').classList.remove('show');
  setTimeout(refresh, 500);
});

$('disconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup-disconnect' });
  setTimeout(refresh, 300);
});

// ---------------- 编辑器选择（自定义下拉） ----------------

interface EditorInfo {
  editor: string;
  editors: Array<{ id: string; label: string; available: boolean }>;
}

let lastEditorSig = '';

function closeEditorDD(): void { $('editorDD').classList.remove('open'); }
$('editorBtn').addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (!$('editorBtn').classList.contains('disabled')) $('editorDD').classList.toggle('open');
});
document.addEventListener('click', (ev) => {
  if (!(ev.target as HTMLElement).closest('#editorDD')) closeEditorDD();
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeEditorDD(); });

async function refreshEditors(): Promise<void> {
  const btnLabel = $('editorLabel');
  const list = $('editorList');
  const r = await chrome.runtime.sendMessage({ type: 'popup-editor-info' }) as {
    ok: boolean; data?: EditorInfo;
  };
  if (!r?.ok || !r.data) {
    if (lastEditorSig !== '__offline__') {
      lastEditorSig = '__offline__';
      btnLabel.textContent = '未连接本地服务';
      list.innerHTML = '';
      $('editorBtn').classList.add('disabled');
      closeEditorDD();
    }
    return;
  }
  const { editor, editors } = r.data;
  // 内容没变就不重建，避免打断用户正在展开的下拉
  const sig = JSON.stringify([editor, editors]);
  if (sig === lastEditorSig) return;
  lastEditorSig = sig;
  $('editorBtn').classList.remove('disabled');
  btnLabel.textContent = editors.find((e) => e.id === editor)?.label ?? editor;
  list.innerHTML = '';
  for (const e of editors) {
    const unavailable = e.id !== 'custom' && !e.available;
    const item = document.createElement('button');
    item.className = 'dd-item' + (e.id === editor ? ' sel' : '') + (unavailable ? ' dim' : '');
    const name = document.createElement('span');
    name.textContent = e.label;
    item.appendChild(name);
    if (e.id === editor) {
      const check = document.createElement('i');
      check.textContent = '✓';
      item.appendChild(check);
    } else if (unavailable) {
      const tag = document.createElement('em');
      tag.textContent = '未检测到';
      item.appendChild(tag);
    }
    item.addEventListener('click', async () => {
      closeEditorDD();
      const rr = await chrome.runtime.sendMessage({
        type: 'popup-editor-select', editor: e.id,
      }) as { ok: boolean; error?: { message?: string } };
      $('meta').textContent = rr.ok
        ? `编辑器已切换：${e.label}`
        : `切换失败：${rr.error?.message ?? '本地服务无响应'}`;
      lastEditorSig = '';
      void refreshEditors();
    });
    list.appendChild(item);
  }
}

// ---------------- 清除痕迹并重置 ----------------

$('wipe').addEventListener('click', () => $('wipeModal').classList.add('show'));
$('wipeCancel').addEventListener('click', () => $('wipeModal').classList.remove('show'));
$('wipeModal').addEventListener('click', (ev) => {
  if (ev.target === ev.currentTarget) $('wipeModal').classList.remove('show');
});
$('wipeConfirm').addEventListener('click', async () => {
  $('wipeConfirm').textContent = '清除中…';
  const r = await chrome.runtime.sendMessage({ type: 'popup-wipe' }) as {
    ok: boolean; serverCleared?: boolean; serverError?: { message?: string } | null;
  };
  $('wipeConfirm').textContent = '确认清除';
  $('wipeModal').classList.remove('show');
  $('meta').textContent = r?.ok
    ? (r.serverCleared ? '已清除痕迹并重置（含服务端缓存）' : `本地已重置；服务端未清：${r.serverError?.message ?? '未连接'}`)
    : '清除失败，请重试';
  await refreshHotkeys();
  setTimeout(refresh, 400);
});

void refresh();
void refreshHotkeys();
setInterval(refresh, 2000);