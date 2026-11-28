import { useRef, useState } from 'react';
import { loadMicroApp } from 'qiankun';

/** 基座壳：导航/页头是基座元素；两个业务区由子应用挂载（默认完整 ProxySandbox） */
export function Shell() {
  const appsRef = useRef({ a: null, b: null });
  const [loaded, setLoaded] = useState(false);

  const mountSubs = () => {
    if (appsRef.current.a) return;
    appsRef.current.a = loadMicroApp({
      name: 'zero-a',
      entry: '//localhost:7321',
      container: '#a-container',
    });
    appsRef.current.b = loadMicroApp({
      name: 'zero-b',
      entry: '//localhost:7322',
      container: '#b-container',
    });
    setLoaded(true);
  };

  const unmountSubs = () => {
    void appsRef.current.a?.unmount();
    void appsRef.current.b?.unmount();
    appsRef.current = { a: null, b: null };
    setLoaded(false);
  };

  return (
    <div className="shell">
      <header className="shell-header">
        <h1>运营平台 · 零接入基座</h1>
        <nav className="shell-nav">
          <button className="nav-btn" onClick={mountSubs}>加载子应用</button>
          <button className="nav-btn" onClick={unmountSubs}>卸载子应用</button>
        </nav>
      </header>
      <main className="shell-body">
        {loaded ? null : <p className="placeholder">点击「加载子应用」挂载业务模块</p>}
        <div className="sub-grid">
          <div id="a-container" className="sub-slot" />
          <div id="b-container" className="sub-slot" />
        </div>
      </main>
    </div>
  );
}