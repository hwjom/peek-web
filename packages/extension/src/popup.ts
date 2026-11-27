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
}

async function refresh(): Promise<void> {
  const s = (await chrome.runtime.sendMessage({ type: 'popup-status' })) as Status;
  const dot = $('dot');
  dot.className = `dot ${s.state}`;
  $('state').textContent = STATE_TEXT[s.state] ?? s.state;
  ($('port') as HTMLInputElement).value = String(s.port || 9427);
  const meta: string[] = [];
  meta.push(s.enabled ? '自动直连已开启' : '已手动断开');
  if (s.authorizedTabs.length) meta.push(`已授权标签页: ${s.authorizedTabs.join(', ')}`);
  if (s.capturingTabs.length) meta.push(`抓包中: ${s.capturingTabs.join(', ')}`);
  $('meta').textContent = meta.join('　|　');
  await refreshEditors();
}

$('save').addEventListener('click', async () => {
  const port = Number(($('port') as HTMLInputElement).value) || 9427;
  await chrome.runtime.sendMessage({ type: 'popup-config', port });
  setTimeout(refresh, 500);
});

$('authorize').addEventListener('click', async () => {
  const r = (await chrome.runtime.sendMessage({ type: 'popup-authorize' })) as { ok: boolean; tabId?: number };
  $('meta').textContent = r.ok ? `已授权标签页 ${r.tabId}` : '授权失败：无活动标签页';
  setTimeout(refresh, 300);
});

$('pick').addEventListener('click', async () => {
  const r = (await chrome.runtime.sendMessage({ type: 'popup-pick' })) as {
    ok: boolean; tabId?: number; error?: { message?: string } | null;
  };
  if (r.ok) {
    $('meta').textContent = `选取模式已开启（标签页 ${r.tabId}）：点击页面元素定位源码，Esc 取消`;
    window.close();
  } else {
    $('meta').textContent = `选取失败：${r.error?.message ?? '页面未接入定位适配器或无活动标签页'}`;
  }
});

$('chat').addEventListener('click', async () => {
  const r = (await chrome.runtime.sendMessage({ type: 'popup-chat-pick' })) as {
    ok: boolean; tabId?: number; error?: { message?: string } | null;
  };
  if (r.ok) {
    $('meta').textContent = `元素对话已开启（标签页 ${r.tabId}）：点击页面元素打开对话面板，Esc 取消`;
    window.close();
  } else {
    $('meta').textContent = `开启失败：${r.error?.message ?? '无活动标签页或页面受限'}`;
  }
});

// ---------------- 编辑器选择 ----------------

interface EditorInfo {
  editor: string;
  editors: Array<{ id: string; label: string; available: boolean }>;
}

let lastEditorSig = '';

async function refreshEditors(): Promise<void> {
  const sel = $('editor') as HTMLSelectElement;
  const r = (await chrome.runtime.sendMessage({ type: 'popup-editor-info' })) as {
    ok: boolean; data?: EditorInfo;
  };
  if (!r?.ok || !r.data) {
    if (lastEditorSig !== '__offline__') {
      lastEditorSig = '__offline__';
      sel.innerHTML = '';
      sel.appendChild(new Option('未连接本地服务', ''));
      sel.disabled = true;
    }
    return;
  }
  const { editor, editors } = r.data;
  // 内容没变就不重建，避免打断用户正在展开的下拉
  const sig = JSON.stringify([editor, editors]);
  if (sig === lastEditorSig) return;
  lastEditorSig = sig;
  sel.disabled = false;
  sel.innerHTML = '';
  for (const e of editors) {
    const label = e.label + (e.id !== 'custom' && !e.available ? '（未检测到）' : '');
    sel.appendChild(new Option(label, e.id, false, e.id === editor));
  }
}

$('editor').addEventListener('change', async () => {
  const sel = $('editor') as HTMLSelectElement;
  const r = (await chrome.runtime.sendMessage({
    type: 'popup-editor-select', editor: sel.value,
  })) as { ok: boolean; error?: { message?: string } };
  $('meta').textContent = r.ok
    ? `编辑器已切换：${sel.options[sel.selectedIndex]?.textContent ?? sel.value}`
    : `切换失败：${r.error?.message ?? '本地服务无响应'}`;
  lastEditorSig = '';
  void refreshEditors();
});

$('disconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup-disconnect' });
  setTimeout(refresh, 300);
});

void refresh();
setInterval(refresh, 2000);