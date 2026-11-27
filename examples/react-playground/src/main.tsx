import React from 'react';
import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { App } from './App';
import './styles.css';

declare const __PEEK_APP_ROOT__: string;

// 仅开发态接入定位适配器；生产构建走不到这里（tree-shaken）
if (import.meta.env.DEV) {
  installPeekReactAdapter({ appId: 'playground', rootDir: __PEEK_APP_ROOT__ });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
