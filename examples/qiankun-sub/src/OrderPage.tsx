import { useState } from 'react';

interface Order {
  id: string;
  customer: string;
  amount: number;
  status: '已支付' | '待支付' | '已退款';
}

const ORDERS: Order[] = [
  { id: 'SO-20261101', customer: '杭州云栖科技', amount: 12800, status: '已支付' },
  { id: 'SO-20261102', customer: '上海浦江贸易', amount: 5600, status: '待支付' },
  { id: 'SO-20261103', customer: '深圳南山电子', amount: 23400, status: '已支付' },
  { id: 'SO-20261104', customer: '北京中关村软件', amount: 980, status: '已退款' },
];

function StatusTag({ status }: { status: Order['status'] }): JSX.Element {
  const cls = status === '已支付' ? 'tag-paid' : status === '待支付' ? 'tag-pending' : 'tag-refund';
  return <span className={`status-tag ${cls}`}>{status}</span>;
}

function Amount({ value }: { value: number }): JSX.Element {
  return <span className="amount">¥{value.toLocaleString('zh-CN')}</span>;
}

/** 子应用业务页：这些元素的源码都在 qiankun-sub 项目里 */
export function OrderPage(): JSX.Element {
  const [filter, setFilter] = useState<'全部' | Order['status']>('全部');
  const rows = filter === '全部' ? ORDERS : ORDERS.filter((o) => o.status === filter);

  return (
    <section className="order-page">
      <div className="order-head">
        <h2>订单列表（子应用 qk-sub 业务代码）</h2>
        <div className="filters">
          {(['全部', '已支付', '待支付', '已退款'] as const).map((f) => (
            <button
              key={f}
              className={`filter-btn ${filter === f ? 'active' : ''}`}
              onClick={() => setFilter(f)}
            >
              {f}
            </button>
          ))}
        </div>
      </div>
      <table className="order-table">
        <thead>
          <tr>
            <th>订单号</th>
            <th>客户</th>
            <th className="col-amount">金额</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id} className="order-row">
              <td>{o.id}</td>
              <td>{o.customer}</td>
              <td className="col-amount"><Amount value={o.amount} /></td>
              <td><StatusTag status={o.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="order-foot">共 {rows.length} 条 · 点击任意行内元素，定位应打开 qiankun-sub 的源码</p>
    </section>
  );
}