import { useState } from 'react';
import { Amount } from './components/Amount';
import { StatusTag } from './components/StatusTag';
import { formatAmount } from './utils/format';

interface Order {
  id: string;
  name: string;
  cents: number;
  status: string;
}

const ORDERS: Order[] = [
  { id: 'A', name: '订单 A', cents: 824000, status: 'paid' },
  { id: 'B', name: '订单 B', cents: 156000, status: 'paid' },
  { id: 'C', name: '订单 C', cents: 9900, status: 'pending' },
];

export function OrderPage() {
  // 条件渲染场景：默认隐藏，反查该行应返回 POSITION_NOT_RENDERED
  const [showSummary, setShowSummary] = useState(false);
  const total = ORDERS.reduce((sum, o) => sum + o.cents, 0);

  return (
    <section className="page">
      <header className="page-head">
        <h1>订单管理</h1>
        <button onClick={() => setShowSummary((v) => !v)}>
          {showSummary ? '隐藏汇总' : '显示汇总'}
        </button>
      </header>

      {showSummary && (
        <div className="summary" data-testid="summary">
          实收合计 <Amount value={formatAmount(total)} />
        </div>
      )}

      <ul className="order-list">
        {ORDERS.map((order) => (
          <li key={order.id} className="order-row">
            <span className="order-name">{order.name}</span>
            <StatusTag status={order.status} />
            <Amount value={formatAmount(order.cents)} />
          </li>
        ))}
      </ul>
    </section>
  );
}
