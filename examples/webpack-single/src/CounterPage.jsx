import { useState } from 'react';

const TASKS = [
  { id: 1, title: '核对投放预算', owner: '投放组', done: true },
  { id: 2, title: '上线活动页 A/B', owner: '前端组', done: false },
  { id: 3, title: '回收渠道数据', owner: '数据组', done: false },
];

function DoneTag({ done }) {
  return <span className={`tag ${done ? 'tag-done' : 'tag-todo'}`}>{done ? '已完成' : '进行中'}</span>;
}

/** Webpack 单应用业务页：所有元素源码都在 webpack-single 项目里 */
export function CounterPage() {
  const [count, setCount] = useState(0);
  const [tasks, setTasks] = useState(TASKS);

  const toggle = (id) => {
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, done: !t.done } : t)));
  };

  return (
    <div className="page">
      <header className="page-head">
        <h1>任务看板（Webpack 单应用 wp-single）</h1>
        <div className="counter">
          <button className="btn" onClick={() => setCount((c) => c - 1)}>−</button>
          <span className="counter-value">{count}</span>
          <button className="btn" onClick={() => setCount((c) => c + 1)}>＋</button>
        </div>
      </header>
      <table className="table">
        <thead>
          <tr><th>任务</th><th>负责组</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
          {tasks.map((t) => (
            <tr key={t.id} className="row">
              <td>{t.title}</td>
              <td>{t.owner}</td>
              <td><DoneTag done={t.done} /></td>
              <td><button className="btn btn-small" onClick={() => toggle(t.id)}>切换状态</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="foot">点击任意元素，定位应打开 webpack-single 项目的源码</p>
    </div>
  );
}