import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { InventoryPage } from './InventoryPage';
import './styles.css';

// ?subonly=1 模拟「别家团队、未接入适配器」的外来子应用：不安装适配器
const SUB_ONLY = new URLSearchParams(location.search).has('subonly');
if (process.env.NODE_ENV !== 'production' && !SUB_ONLY) {
  installPeekReactAdapter({ appId: 'qkw-sub2', rootDir: __PEEK_APP_ROOT__ });
}

let root = null;

function render(container) {
  const mountNode = container ? container.querySelector('#root') : document.getElementById('root');
  if (!mountNode) return;
  root = ReactDOM.createRoot(mountNode);
  root.render(<InventoryPage />);
}

export async function bootstrap() {}

export async function mount(props) {
  render(props.container);
}

export async function unmount() {
  root?.unmount();
  root = null;
}

// 独立运行：直接访问 7212 也能调试
if (!window.__POWERED_BY_QIANKUN__) {
  render();
}