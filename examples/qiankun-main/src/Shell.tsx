import { useRef, useState } from 'react';
import { loadMicroApp, type MicroApp } from 'qiankun';

/** 基座外壳：导航与页头是主应用自己的元素；业务区由子应用挂载 */
export function Shell(): JSX.Element {
  const appRef = useRef<MicroApp | null>(null);
  const [loaded, setLoaded] = useState(false);

  const mountSub = (): void => {
    if (appRef.current) return;
    appRef.current = loadMicroApp({
      name: 'qk-sub',
      entry: '//localhost:7101',
      container: '#subapp-container',
    });
    setLoaded(true);
  };

  const unmountSub = (): void => {
    void appRef.current?.unmount();
    appRef.current = null;
    setLoaded(false);
  };

  return (
    <div className="shell">
      <header className="shell-header">
        <h1>营销中台 · 基座（主应用 qk-main）</h1>
        <nav className="shell-nav">
          <button className="nav-btn" onClick={mountSub}>加载订单子应用</button>
          <button className="nav-btn" onClick={unmountSub}>卸载子应用</button>
          <span className="nav-tag">主应用元素：定位应命中 qiankun-main 项目</span>
        </nav>
      </header>
      <main className="shell-body">
        {loaded ? null : <p className="placeholder">点击「加载订单子应用」挂载业务模块</p>}
        <div id="subapp-container" />
      </main>
    </div>
  );
}