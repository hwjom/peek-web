import { useRef, useState } from 'react';
import { loadMicroApp } from 'qiankun';

/**
 * 纯净基座：导航/页头是基座自己的元素；两个业务区分别由子应用挂载。
 * loadMicroApp 默认 sandbox:true —— Webpack 子应用跑完整 ProxySandbox。
 * 基座本身不含任何 peek 相关代码。
 */
export function Shell() {
  const appsRef = useRef({ ours: null, foreign: null });
  const [loaded, setLoaded] = useState(false);

  const mountSubs = () => {
    if (appsRef.current.ours) return;
    appsRef.current.ours = loadMicroApp({
      name: 'qc-ours',
      entry: '//localhost:7221',
      container: '#ours-container',
    });
    appsRef.current.foreign = loadMicroApp({
      name: 'qc-foreign',
      entry: '//localhost:7222',
      container: '#foreign-container',
    });
    setLoaded(true);
  };

  const unmountSubs = () => {
    void appsRef.current.ours?.unmount();
    void appsRef.current.foreign?.unmount();
    appsRef.current = { ours: null, foreign: null };
    setLoaded(false);
  };

  return (
    <div className="shell">
      <header className="shell-header">
        <h1>营销中台 · 纯净基座（未接入定位适配器）</h1>
        <nav className="shell-nav">
          <button className="nav-btn" onClick={mountSubs}>加载子应用</button>
          <button className="nav-btn" onClick={unmountSubs}>卸载子应用</button>
          <span className="nav-tag">基座元素不应被定位到任何项目</span>
        </nav>
      </header>
      <main className="shell-body">
        {loaded ? null : <p className="placeholder">点击「加载子应用」挂载业务模块</p>}
        <div className="sub-grid">
          <div id="ours-container" className="sub-slot" />
          <div id="foreign-container" className="sub-slot" />
        </div>
      </main>
    </div>
  );
}