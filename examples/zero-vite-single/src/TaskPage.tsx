import { useState } from 'react';

// —— 漂移敏感区：多行类型别名（esbuild/tsc 剥类型时可能压缩行数）——
type Task = {
  id: string;
  title: string;
  owner: string;
  priority:
    | 'high'
    | 'medium'
    | 'low';
  done: boolean;
};

// 多行泛型 + 多行函数签名
function pickDone<
  T extends {
    done: boolean;
    title: string;
  },
>(
  rows: T[],
  onlyDone: boolean,
): T[] {
  return onlyDone ? rows.filter((r) => r.done) : rows;
}

const TASKS: Task[] = [
  { id: 'T-01', title: '接入营销中台', owner: '伟杰', priority: 'high', done: true },
  { id: 'T-02', title: 'H5 活动页编辑器', owner: '晓青', priority: 'medium', done: false },
  { id: 'T-03', title: '年报动画调研', owner: '子墨', priority: 'low', done: false },
  { id: 'T-04', title: 'Schema 渲染优化', owner: '伟杰', priority: 'high', done: true },
];

interface BadgeProps {
  priority: Task['priority'];
  label?: string;
}

function PriorityBadge({
  priority,
  label,
}: BadgeProps) {
  return <span className={`pri pri-${priority}`}>{label ?? priority}</span>;
}

/** 业务页：所有 JSX 都在多行类型声明之后，行号漂移一测便知 */
export function TaskPage() {
  const [onlyDone, setOnlyDone] = useState(false);
  const rows = pickDone(TASKS, onlyDone);

  return (
    <section className="task-page">
      <div className="task-head">
        <h2>任务看板（零接入 Vite 单应用）</h2>
        <label className="task-toggle">
          <input
            type="checkbox"
            checked={onlyDone}
            onChange={(e) => setOnlyDone(e.target.checked)}
          />
          只看已完成
        </label>
      </div>
      <table className="task-table">
        <thead>
          <tr><th>编号</th><th>任务</th><th>负责人</th><th>优先级</th></tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.id} className="task-row">
              <td>{t.id}</td>
              <td className={t.done ? 'done' : ''}>{t.title}</td>
              <td>{t.owner}</td>
              <td><PriorityBadge priority={t.priority} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="task-foot">共 {rows.length} 条 · 本页无任何定位插件接入</p>
    </section>
  );
}