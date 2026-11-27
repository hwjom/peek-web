import ReactDOM from 'react-dom/client';
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
import { Shell } from './Shell';
import './styles.css';

if (process.env.NODE_ENV !== 'production') {
  installPeekReactAdapter({ appId: 'qkw-main', rootDir: __PEEK_APP_ROOT__ });
}

ReactDOM.createRoot(document.getElementById('root')).render(<Shell />);