import { useState } from 'react';

const COUPONS = [
  { id: 'CV-01', name: '满 300 减 40', total: 50000, left: 12800 },
  { id: 'CV-02', name: '满 100 减 15', total: 80000, left: 3200 },
  { id: 'CV-03', name: '新人免邮券', total: 20000, left: 19600 },
  { id: 'CV-04', name: '会员 95 折', total: 10000, left: 450 },
];

/** 子应用B业务页：券库存 */
export function CouponPage() {
  const [onlyLow, setOnlyLow] = useState(false);
  const rows = onlyLow ? COUPONS.filter((c) => c.left / c.total < 0.1) : COUPONS;

  return (
    <section className="coupon-page">
      <div className="coupon-head">
        <h2>券库存（零接入子应用B）</h2>
        <label className="coupon-toggle">
          <input type="checkbox" checked={onlyLow} onChange={(e) => setOnlyLow(e.target.checked)} />
          只看告急
        </label>
      </div>
      <table className="coupon-table">
        <thead>
          <tr><th>编号</th><th>券</th><th className="num">总量</th><th className="num">剩余</th></tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id} className="coupon-row">
              <td>{c.id}</td>
              <td>{c.name}</td>
              <td className="num">{c.total.toLocaleString('zh-CN')}</td>
              <td className="num">{c.left.toLocaleString('zh-CN')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="coupon-foot">共 {rows.length} 条</p>
    </section>
  );
}