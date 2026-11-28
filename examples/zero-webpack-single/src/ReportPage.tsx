import { useState } from 'react';

// —— 漂移敏感区 1：多行 interface（tsc 剥掉后整段消失）——
interface ReportRow {
  id: string;
  channel: string;
  pv: number;
  uv: number;
  conversion:
    | 'up'
    | 'down'
    | 'flat';
}

// —— 漂移敏感区 2：多行类型别名 + 多行泛型函数 ——
type SortKey =
  | 'pv'
  | 'uv';

function sortRows<
  T extends {
    pv: number;
    uv: number;
  },
>(
  rows: T[],
  key: SortKey,
): T[] {
  return [...rows].sort((a, b) => b[key] - a[key]);
}

const ROWS: ReportRow[] = [
  { id: 'R-01', channel: '抖音信息流', pv: 152300, uv: 88400, conversion: 'up' },
  { id: 'R-02', channel: '小红书种草', pv: 96500, uv: 61200, conversion: 'flat' },
  { id: 'R-03', channel: '微信社群', pv: 43800, uv: 30100, conversion: 'down' },
  { id: 'R-04', channel: 'B站合作', pv: 71200, uv: 45600, conversion: 'up' },
];

// —— 漂移敏感区 3：多行 props 解构 + 类型注解 ——
function TrendTag({
  trend,
}: {
  trend: ReportRow['conversion'];
}) {
  const icon = trend === 'up' ? '↗' : trend === 'down' ? '↘' : '→';
  return <span className={`trend trend-${trend}`}>{icon} {trend}</span>;
}

/** 业务页：JSX 全部位于三段可剥类型之后，tsc 压缩行数会直接体现为行号漂移 */
export function ReportPage() {
  const [sortKey, setSortKey] = useState<SortKey>('pv');
  const rows = sortRows(ROWS, sortKey);

  return (
    <section className="report-page">
      <div className="report-head">
        <h2>渠道报表（零接入 Webpack+TS 单应用）</h2>
        <div className="sorts">
          {(['pv', 'uv'] as const).map((k) => (
            <button
              key={k}
              className={`sort-btn ${sortKey === k ? 'active' : ''}`}
              onClick={() => setSortKey(k)}
            >
              按 {k.toUpperCase()} 排序
            </button>
          ))}
        </div>
      </div>
      <table className="report-table">
        <thead>
          <tr><th>编号</th><th>渠道</th><th className="num">PV</th><th className="num">UV</th><th>转化</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="report-row">
              <td>{r.id}</td>
              <td>{r.channel}</td>
              <td className="num">{r.pv.toLocaleString('zh-CN')}</td>
              <td className="num">{r.uv.toLocaleString('zh-CN')}</td>
              <td><TrendTag trend={r.conversion} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="report-foot">共 {rows.length} 条 · ts-loader→babel 双段管线，无任何定位插件</p>
    </section>
  );
}