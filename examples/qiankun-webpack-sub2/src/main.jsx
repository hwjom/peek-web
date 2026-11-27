import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { InventoryPage } from './InventoryPage';
import './styles.css';

// 模块顶层安装：qiankun 加载入口脚本时执行（此时已在 ProxySandbox 内）。
// 适配器内部锚定真实 window（document.defaultView），沙箱下同样生效。
if (process.env.NODE_ENV !== 'production') {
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