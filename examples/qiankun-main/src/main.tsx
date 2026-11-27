import React from 'react';
import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { Shell } from './Shell';
import './styles.css';

declare const __PEEK_APP_ROOT__: string;

// 主应用（基座）适配器：appId 与子应用不同，工作区各自注册
if (import.meta.env.DEV) {
  installPeekReactAdapter({ appId: 'qk-main', rootDir: __PEEK_APP_ROOT__ });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Shell />
  </React.StrictMode>,
);