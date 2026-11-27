import { useState } from 'react';

const ORDERS = [
  { id: 'SO-20261201', customer: '杭州云栖科技', amount: 12800, status: '已支付' },
  { id: 'SO-20261202', customer: '上海浦江贸易', amount: 5600, status: '待支付' },
  { id: 'SO-20261203', customer: '深圳南山电子', amount: 23400, status: '已支付' },
  { id: 'SO-20261204', customer: '北京中关村软件', amount: 980, status: '已退款' },
];

function StatusTag({ status }) {
  const cls = status === '已支付' ? 'tag-paid' : status === '待支付' ? 'tag-pending' : 'tag-refund';
  return <span className={`status-tag ${cls}`}>{status}</span>;
}

function Amount({ value }) {
  return <span className="amount">¥{value.toLocaleString('zh-CN')}</span>;
}

/** 子应用一业务页：这些元素的源码都在 qiankun-webpack-sub1 项目里 */
export function OrderPage() {
  const [filter, setFilter] = useState('全部');
  const rows = filter === '全部' ? ORDERS : ORDERS.filter((o) => o.status === filter);

  return (
    <section className="order-page">
      <div className="order-head">
        <h2>订单列表（Webpack 子应用 qkw-sub1）</h2>
        <div className="filters">
          {['全部', '已支付', '待支付', '已退款'].map((f) => (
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
      <p className="order-foot">共 {rows.length} 条 · 点击行内元素，定位应打开 qiankun-webpack-sub1 的源码</p>
    </section>
  );
}