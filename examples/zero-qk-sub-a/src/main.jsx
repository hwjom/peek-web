import ReactDOM from 'react-dom/client';
import { CampaignPage } from './CampaignPage';
import './styles.css';

let root = null;

function render(container) {
  const mountNode = container ? container.querySelector('#root') : document.getElementById('root');
  if (!mountNode) return;
  root = ReactDOM.createRoot(mountNode);
  root.render(<CampaignPage />);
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