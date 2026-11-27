import { useRef, useState } from 'react';
import { loadMicroApp } from 'qiankun';

/**
 * 基座外壳：导航/页头是主应用元素；两个业务区分别由子应用挂载。
 * loadMicroApp 默认 sandbox:true —— Webpack 子应用跑完整 ProxySandbox（非 useDevMode）。
 */
export function Shell() {
  const appsRef = useRef({ sub1: null, sub2: null });
  const [loaded, setLoaded] = useState(false);
  const subOnly = new URLSearchParams(location.search).has('subonly');

  const mountSubs = () => {
    if (appsRef.current.sub1) return;
    appsRef.current.sub1 = loadMicroApp({
      name: 'qkw-sub1',
      entry: '//localhost:7211',
      container: '#sub1-container',
    });
    if (!subOnly) {
      appsRef.current.sub2 = loadMicroApp({
        name: 'qkw-sub2',
        entry: '//localhost:7212',
        container: '#sub2-container',
      });
    }
    setLoaded(true);
  };

  const unmountSubs = () => {
    void appsRef.current.sub1?.unmount();
    void appsRef.current.sub2?.unmount();
    appsRef.current = { sub1: null, sub2: null };
    setLoaded(false);
  };

  return (
    <div className="shell">
      <header className="shell-header">
        <h1>营销中台 · 基座（Webpack 主应用 qkw-main）</h1>
        <nav className="shell-nav">
          <button className="nav-btn" onClick={mountSubs}>加载两个子应用</button>
          <button className="nav-btn" onClick={unmountSubs}>卸载子应用</button>
          <span className="nav-tag">主应用元素：定位应命中 qiankun-webpack-main 项目</span>
        </nav>
      </header>
      <main className="shell-body">
        {loaded ? null : <p className="placeholder">点击「加载两个子应用」挂载订单与库存模块</p>}
        <div className="sub-grid">
          <div id="sub1-container" className="sub-slot" />
          <div id="sub2-container" className="sub-slot" />
        </div>
      </main>
    </div>
  );
}