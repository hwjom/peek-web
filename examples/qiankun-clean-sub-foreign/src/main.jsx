import ReactDOM from 'react-dom/client';
import { ForeignPage } from './ForeignPage';
import './styles.css';

// 外来子应用：不引入、不安装任何 peek 适配器

let root = null;

function render(container) {
  const mountNode = container ? container.querySelector('#root') : document.getElementById('root');
  if (!mountNode) return;
  root = ReactDOM.createRoot(mountNode);
  root.render(<ForeignPage />);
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