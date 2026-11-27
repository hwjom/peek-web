import { useState } from 'react';

const STOCK = [
  { sku: 'SKU-A100', name: '无线机械键盘', warehouse: '杭州仓', qty: 320, safe: 100 },
  { sku: 'SKU-B200', name: '27 寸显示器', warehouse: '上海仓', qty: 45, safe: 60 },
  { sku: 'SKU-C300', name: '扩展坞', warehouse: '杭州仓', qty: 890, safe: 200 },
  { sku: 'SKU-D400', name: '人体工学椅', warehouse: '广州仓', qty: 12, safe: 30 },
];

function StockTag({ qty, safe }) {
  const low = qty < safe;
  return <span className={`stock-tag ${low ? 'stock-low' : 'stock-ok'}`}>{low ? '低于安全库存' : '充足'}</span>;
}

/** 子应用二业务页：这些元素的源码都在 qiankun-webpack-sub2 项目里 */
export function InventoryPage() {
  const [onlyLow, setOnlyLow] = useState(false);
  const rows = onlyLow ? STOCK.filter((s) => s.qty < s.safe) : STOCK;

  return (
    <section className="inv-page">
      <div className="inv-head">
        <h2>库存看板（Webpack 子应用 qkw-sub2）</h2>
        <label className="inv-toggle">
          <input type="checkbox" checked={onlyLow} onChange={(e) => setOnlyLow(e.target.checked)} />
          只看低库存
        </label>
      </div>
      <table className="inv-table">
        <thead>
          <tr>
            <th>SKU</th>
            <th>商品</th>
            <th>仓库</th>
            <th className="col-qty">数量</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.sku} className="inv-row">
              <td>{s.sku}</td>
              <td>{s.name}</td>
              <td>{s.warehouse}</td>
              <td className="col-qty">{s.qty}</td>
              <td><StockTag qty={s.qty} safe={s.safe} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="inv-foot">共 {rows.length} 条 · 点击行内元素，定位应打开 qiankun-webpack-sub2 的源码</p>
    </section>
  );
}