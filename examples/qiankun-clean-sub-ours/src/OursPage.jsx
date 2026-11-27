import { useState } from 'react';

const ORDERS = [
  { id: 'SO-20261205', customer: '杭州云栖科技', amount: 12800, status: '已支付' },
  { id: 'SO-20261206', customer: '上海浦江贸易', amount: 5600, status: '待支付' },
  { id: 'SO-20261207', customer: '深圳南山电子', amount: 23400, status: '已支付' },
  { id: 'SO-20261208', customer: '北京中关村软件', amount: 980, status: '已退款' },
];

function StatusTag({ status }) {
  const cls = status === '已支付' ? 'tag-paid' : status === '待支付' ? 'tag-pending' : 'tag-refund';
  return <span className={`status-tag ${cls}`}>{status}</span>;
}

/** 我方子应用业务页：元素源码都在 qiankun-clean-sub-ours 项目里 */
export function OursPage() {
  const [filter, setFilter] = useState('全部');
  const rows = filter === '全部' ? ORDERS : ORDERS.filter((o) => o.status === filter);

  return (
    <section className="ours-page">
      <div className="ours-head">
        <h2>订单列表（我方子应用 qc-ours）</h2>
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
      <table className="ours-table">
        <thead>
          <tr><th>订单号</th><th>客户</th><th className="col-amount">金额</th><th>状态</th></tr>
        </thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id} className="ours-row">
              <td>{o.id}</td>
              <td>{o.customer}</td>
              <td className="col-amount">¥{o.amount.toLocaleString('zh-CN')}</td>
              <td><StatusTag status={o.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ours-foot">共 {rows.length} 条 · 点击行内元素应定位到本项目源码</p>
    </section>
  );
}