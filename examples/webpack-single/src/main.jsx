import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { CounterPage } from './CounterPage';
import './styles.css';

// Webpack 没有 vite 插件注入宏，__PEEK_APP_ROOT__ 由 DefinePlugin 提供（webpack.config.js）
if (process.env.NODE_ENV !== 'production') {
  installPeekReactAdapter({ appId: 'wp-single', rootDir: __PEEK_APP_ROOT__ });
}

ReactDOM.createRoot(document.getElementById('root')).render(<CounterPage />);