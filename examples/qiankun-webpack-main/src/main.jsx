import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { Shell } from './Shell';
import './styles.css';

// ?subonly=1 模拟「基座不装适配器、仅子应用接入」的子应用-only 场景
const SUB_ONLY = new URLSearchParams(location.search).has('subonly');
if (process.env.NODE_ENV !== 'production' && !SUB_ONLY) {
  installPeekReactAdapter({ appId: 'qkw-main', rootDir: __PEEK_APP_ROOT__ });
}

ReactDOM.createRoot(document.getElementById('root')).render(<Shell />);