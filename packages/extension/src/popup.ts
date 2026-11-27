const $ = (id: string) => document.getElementById(id)!;

const STATE_TEXT: Record<string, string> = {
  connected: '已连接本地 MCP 服务',
  connecting: '连接中…',
  disconnected: '未连接',
};

interface Status {
  state: string;
  port: number;
  hasToken: boolean;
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
  meta.push(s.hasToken ? '令牌已保存' : '尚未配置令牌');
  if (s.authorizedTabs.length) meta.push(`已授权标签页: ${s.authorizedTabs.join(', ')}`);
  if (s.capturingTabs.length) meta.push(`抓包中: ${s.capturingTabs.join(', ')}`);
  $('meta').textContent = meta.join('　|　');
}

$('save').addEventListener('click', async () => {
  const port = Number(($('port') as HTMLInputElement).value) || 9427;
  const token = ($('token') as HTMLInputElement).value.trim();
  await chrome.runtime.sendMessage({ type: 'popup-config', port, token });
  ($('token') as HTMLInputElement).value = '';
  setTimeout(refresh, 500);
});

$('authorize').addEventListener('click', async () => {
  const r = (await chrome.runtime.sendMessage({ type: 'popup-authorize' })) as { ok: boolean; tabId?: number };
  $('meta').textContent = r.ok ? `已授权标签页 ${r.tabId}` : '授权失败：无活动标签页';
  setTimeout(refresh, 300);
});

$('disconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup-disconnect' });
  setTimeout(refresh, 300);
});

void refresh();
setInterval(refresh, 2000);