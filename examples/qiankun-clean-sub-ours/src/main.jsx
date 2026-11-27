import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { OursPage } from './OursPage';
import './styles.css';

// 我方子应用：唯一接入适配器的一方；__PEEK_APP_ROOT__ 由 webpack 插件注入
if (process.env.NODE_ENV !== 'production') {
  installPeekReactAdapter({ appId: 'qc-ours', rootDir: __PEEK_APP_ROOT__ });
}

let root = null;

function render(container) {
  const mountNode = container ? container.querySelector('#root') : document.getElementById('root');
  if (!mountNode) return;
  root = ReactDOM.createRoot(mountNode);
  root.render(<OursPage />);
}

export async function bootstrap() {}

export async function mount(props) {
  render(props.container);
}

export async function unmount() {
  root?.unmount();
  root = null;
}

if (!window.__POWERED_BY_QIANKUN__) {
  render();
}