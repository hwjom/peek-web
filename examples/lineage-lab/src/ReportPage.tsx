import { useCallback, useEffect, useState } from 'react';

interface OrderRow {
  id: string;
  amount: number;
  status: string;
}

interface ReportData {
  totalAmount: number;
  totalText: string;
  conversionRate: number;
  orderCount: number;
  statusLabel: string;
  list: OrderRow[];
}

const fmtMoney = (n: number) => `¥ ${n.toLocaleString('en-US')}`;

export function ReportPage() {
  const [data, setData] = useState<ReportData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch('/api/report')
      .then((r) => r.json())
      .then((res: { code: number; data: ReportData }) => setData(res.data))
      .catch((e: unknown) => setError(String(e)));
  }, []);

  useEffect(load, [load]);

  if (error) return <p className="error">加载失败：{error}</p>;
  if (!data) return <p className="loading">加载中…</p>;

  return (
    <main className="page">
      <h1>活动总览</h1>
      <section className="cards">
        <div className="card">
          <span className="label">成交金额</span>
          <strong className="amount">{fmtMoney(data.totalAmount)}</strong>
        </div>
        <div className="card">
          <span className="label">转化率</span>
          <strong className="rate">{data.conversionRate}%</strong>
        </div>
        <div className="card">
          <span className="label">订单数</span>
          <strong className="count">{data.orderCount}</strong>
        </div>
        <div className="card">
          <span className="label">活动状态</span>
          <strong className="status">{data.statusLabel}</strong>
        </div>
      </section>

      <h2>订单明细</h2>
      <table className="orders">
        <thead>
          <tr><th>订单号</th><th>金额</th><th>状态</th></tr>
        </thead>
        <tbody>
          {data.list.map((row) => (
            <tr key={row.id} className="order-row">
              <td>{row.id}</td>
              <td className="row-amount">{fmtMoney(row.amount)}</td>
              <td>{row.status}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <button className="reload" onClick={load}>重新拉取数据</button>
    </main>
  );
}