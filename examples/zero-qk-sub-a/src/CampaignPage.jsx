import { useState } from 'react';

const CAMPAIGNS = [
  { id: 'CP-101', name: '双十二主会场', channel: 'App 首页', status: '进行中' },
  { id: 'CP-102', name: '年终会员日', channel: '小程序', status: '待上线' },
  { id: 'CP-103', name: '新客首单礼', channel: 'H5 落地页', status: '进行中' },
  { id: 'CP-104', name: '老客召回', channel: '短信', status: '已结束' },
];

function StatusTag({ status }) {
  const cls = status === '进行中' ? 'tag-live' : status === '待上线' ? 'tag-wait' : 'tag-end';
  return <span className={`status-tag ${cls}`}>{status}</span>;
}

/** 子应用A业务页：活动列表 */
export function CampaignPage() {
  const [filter, setFilter] = useState('全部');
  const rows = filter === '全部' ? CAMPAIGNS : CAMPAIGNS.filter((c) => c.status === filter);

  return (
    <section className="campaign-page">
      <div className="campaign-head">
        <h2>活动列表（零接入子应用A）</h2>
        <div className="filters">
          {['全部', '进行中', '待上线', '已结束'].map((f) => (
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
      <table className="campaign-table">
        <thead>
          <tr><th>编号</th><th>活动</th><th>投放渠道</th><th>状态</th></tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id} className="campaign-row">
              <td>{c.id}</td>
              <td>{c.name}</td>
              <td>{c.channel}</td>
              <td><StatusTag status={c.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="campaign-foot">共 {rows.length} 条</p>
    </section>
  );
}