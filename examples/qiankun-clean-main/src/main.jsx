import ReactDOM from 'react-dom/client';
import { Shell } from './Shell';
import './styles.css';

// 纯净基座：不引入、不安装任何 peek 适配器
ReactDOM.createRoot(document.getElementById('root')).render(<Shell />);