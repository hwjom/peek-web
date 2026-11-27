import ReactDOM from 'react-dom/client';
import { renderWithQiankun, qiankunWindow } from 'vite-plugin-qiankun/dist/helper';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { OrderPage } from './OrderPage';
import './styles.css';

declare const __PEEK_APP_ROOT__: string;

// 子应用适配器：业务源码都在本项目，定位归属应路由到 qk-sub
if (import.meta.env.DEV) {
  installPeekReactAdapter({ appId: 'qk-sub', rootDir: __PEEK_APP_ROOT__ });
}

let root: ReactDOM.Root | null = null;

function render(container?: HTMLElement): void {
  const mountNode = container
    ? container.querySelector('#root')
    : document.getElementById('root');
  if (!mountNode) return;
  root = ReactDOM.createRoot(mountNode);
  root.render(<OrderPage />);
}

if (qiankunWindow.__POWERED_BY_QIANKUN__) {
  renderWithQiankun({
    bootstrap() {},
    mount(props) {
      render(props.container as HTMLElement | undefined);
    },
    unmount() {
      root?.unmount();
      root = null;
    },
    update() {},
  });
} else {
  // 独立运行模式：直接访问 7101 也能调试业务页面
  render();
}