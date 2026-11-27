import { useState } from 'react';

const STOCK = [
  { sku: 'FKU-A100', name: '无线机械键盘', warehouse: '杭州仓', qty: 320, safe: 100 },
  { sku: 'FKU-B200', name: '27 寸显示器', warehouse: '上海仓', qty: 45, safe: 60 },
  { sku: 'FKU-C300', name: '扩展坞', warehouse: '杭州仓', qty: 890, safe: 200 },
  { sku: 'FKU-D400', name: '人体工学椅', warehouse: '广州仓', qty: 12, safe: 30 },
];

/** 外来子应用业务页：未接入适配器，元素不应被定位到任何我方项目 */
export function ForeignPage() {
  const [onlyLow, setOnlyLow] = useState(false);
  const rows = onlyLow ? STOCK.filter((s) => s.qty < s.safe) : STOCK;

  return (
    <section className="foreign-page">
      <div className="foreign-head">
        <h2>库存看板（外来子应用 · 未接入定位）</h2>
        <label className="foreign-toggle">
          <input type="checkbox" checked={onlyLow} onChange={(e) => setOnlyLow(e.target.checked)} />
          只看低库存
        </label>
      </div>
      <table className="foreign-table">
        <thead>
          <tr><th>SKU</th><th>商品</th><th>仓库</th><th className="col-qty">数量</th></tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.sku} className="foreign-row">
              <td>{s.sku}</td>
              <td>{s.name}</td>
              <td>{s.warehouse}</td>
              <td className="col-qty">{s.qty}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="foreign-foot">外来子应用：定位应返回非本应用，不开错项目</p>
    </section>
  );
}