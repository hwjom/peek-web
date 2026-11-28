import React, { useState } from 'react';

function InputSection() {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [bio, setBio] = useState('');
  const [city, setCity] = useState('');
  const [fruit, setFruit] = useState('apple');
  const [agree, setAgree] = useState(false);
  const [gender, setGender] = useState('');
  return (
    <section className="card" data-testid="input-section">
      <h2>输入 / 选择</h2>
      <div className="row">
        <label htmlFor="name">姓名</label>
        <input id="name" data-testid="name-input" type="text" value={name}
          onChange={(e) => setName(e.target.value)} placeholder="输入姓名" />
      </div>
      <div className="row">
        <label htmlFor="email">邮箱</label>
        <input id="email" data-testid="email-input" type="email" value={email}
          onChange={(e) => setEmail(e.target.value)} placeholder="a@b.com" />
      </div>
      <div className="row">
        <label htmlFor="bio">简介</label>
        <textarea id="bio" data-testid="bio-input" value={bio}
          onChange={(e) => setBio(e.target.value)} placeholder="多行文本" />
      </div>
      <div className="row">
        <label htmlFor="city">城市</label>
        <select id="city" data-testid="city-select" value={city} onChange={(e) => setCity(e.target.value)}>
          <option value="">请选择</option>
          <option value="hangzhou">杭州</option>
          <option value="beijing">北京</option>
          <option value="shanghai">上海</option>
        </select>
      </div>
      <div className="row">
        <label htmlFor="fruit">水果</label>
        <select id="fruit" data-testid="fruit-select" value={fruit} onChange={(e) => setFruit(e.target.value)}>
          <option value="apple">苹果</option>
          <option value="banana">香蕉</option>
          <option value="cherry">樱桃</option>
        </select>
      </div>
      <div className="row">
        <label>
          <input type="checkbox" data-testid="agree-check" checked={agree}
            onChange={(e) => setAgree(e.target.checked)} /> 同意条款
        </label>
        <label><input type="radio" name="gender" value="male" data-testid="gender-male"
          checked={gender === 'male'} onChange={(e) => setGender(e.target.value)} /> 男</label>
        <label><input type="radio" name="gender" value="female" data-testid="gender-female"
          checked={gender === 'female'} onChange={(e) => setGender(e.target.value)} /> 女</label>
      </div>
      <div className="output" data-testid="input-output">
        {`姓名=${name} | 邮箱=${email} | 城市=${city} | 水果=${fruit} | 同意=${agree} | 性别=${gender}\n简介=${bio}`}
      </div>
    </section>
  );
}

function HoverSection() {
  const [hover, setHover] = useState(false);
  const [count, setCount] = useState(0);
  return (
    <section className="card" data-testid="hover-section">
      <h2>悬停 Hover</h2>
      <div
        className={`hover-zone${hover ? ' is-hover' : ''}`}
        data-testid="hover-zone"
        onMouseEnter={() => { setHover(true); setCount((c) => c + 1); }}
        onMouseLeave={() => setHover(false)}
      >
        {hover ? '悬停中' : '把鼠标移进来'}
      </div>
      <div className="output" data-testid="hover-output">
        {`hover=${hover} | enterCount=${count}`}
      </div>
    </section>
  );
}

function KeyboardSection() {
  const [last, setLast] = useState('');
  const [keys, setKeys] = useState<string[]>([]);
  return (
    <section className="card" data-testid="keyboard-section">
      <h2>键盘 Keyboard</h2>
      <input
        type="text"
        data-testid="key-input"
        placeholder="聚焦后按键"
        onKeyDown={(e) => {
          setLast(`${e.key} (code=${e.code}${e.ctrlKey ? ' +ctrl' : ''}${e.shiftKey ? ' +shift' : ''}${e.altKey ? ' +alt' : ''}${e.metaKey ? ' +meta' : ''})`);
          setKeys((k) => [...k.slice(-9), e.key]);
        }}
      />
      <div className="output keylog" data-testid="key-output">
        {`last=${last}\nseq=${keys.join(',')}`}
      </div>
    </section>
  );
}

function DragSection() {
  const [left, setLeft] = useState(['任务一', '任务二', '任务三']);
  const [right, setRight] = useState<string[]>([]);
  const [over, setOver] = useState<'left' | 'right' | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);

  function move(item: string, to: 'left' | 'right') {
    if (to === 'right') {
      setLeft((l) => l.filter((x) => x !== item));
      setRight((r) => (r.includes(item) ? r : [...r, item]));
    } else {
      setRight((r) => r.filter((x) => x !== item));
      setLeft((l) => (l.includes(item) ? l : [...l, item]));
    }
  }

  function col(side: 'left' | 'right', items: string[]) {
    return (
      <div
        className={`drop-col${over === side ? ' over' : ''}`}
        data-testid={`drop-${side}`}
        onDragOver={(e) => { e.preventDefault(); setOver(side); }}
        onDragLeave={() => setOver(null)}
        onDrop={(e) => {
          e.preventDefault();
          const item = e.dataTransfer.getData('text/plain');
          if (item) move(item, side);
          setOver(null);
          setDragging(null);
        }}
      >
        <strong>{side === 'left' ? '待办' : '完成'}</strong>
        {items.map((it) => (
          <div
            key={it}
            className={`drag-item${dragging === it ? ' dragging' : ''}`}
            data-testid={`drag-${it}`}
            draggable
            onDragStart={(e) => { e.dataTransfer.setData('text/plain', it); setDragging(it); }}
            onDragEnd={() => setDragging(null)}
          >
            {it}
          </div>
        ))}
      </div>
    );
  }

  return (
    <section className="card" data-testid="drag-section">
      <h2>HTML5 拖拽</h2>
      <div className="drag-wrap">
        {col('left', left)}
        {col('right', right)}
      </div>
      <div className="output" data-testid="drag-output">
        {`待办=${left.join(',')} | 完成=${right.join(',')}`}
      </div>
    </section>
  );
}

function DialogSection() {
  const [log, setLog] = useState('');
  return (
    <section className="card" data-testid="dialog-section">
      <h2>对话框 Dialog</h2>
      <div className="row">
        <button data-testid="btn-alert" onClick={() => { alert('这是 alert'); setLog('alert closed'); }}>alert</button>
        <button data-testid="btn-confirm" onClick={() => { const ok = confirm('确定吗？'); setLog(`confirm=${ok}`); }}>confirm</button>
        <button data-testid="btn-prompt" onClick={() => { const v = prompt('输入点什么'); setLog(`prompt=${v}`); }}>prompt</button>
      </div>
      <div className="output" data-testid="dialog-output">{log}</div>
    </section>
  );
}

function UploadSection() {
  const [files, setFiles] = useState<string[]>([]);
  return (
    <section className="card" data-testid="upload-section">
      <h2>文件上传</h2>
      <input
        type="file"
        data-testid="file-input"
        multiple
        onChange={(e) => setFiles(Array.from(e.target.files ?? []).map((f) => `${f.name}(${f.size}B)`))}
      />
      <div className="output" data-testid="upload-output">{files.join(' | ') || '未选择文件'}</div>
    </section>
  );
}

function NavSection() {
  return (
    <section className="card" data-testid="nav-section">
      <h2>多页 / 新标签</h2>
      <div className="row">
        <a className="link" href="/next.html" data-testid="link-next">跳转到 next.html</a>
        <a className="link" href="/next.html" target="_blank" rel="noreferrer" data-testid="link-newtab">新标签打开 next.html</a>
      </div>
    </section>
  );
}

export function App() {
  return (
    <main className="shell">
      <nav className="topnav">Interaction Lab · 纯业务交互测试台（无 peek 适配器）</nav>
      <h1>交互命令测试台</h1>
      <p className="sub">本页是普通 React 业务 UI，未接入任何 peek 代码，用于验证插件对普通页面的交互能力。</p>
      <InputSection />
      <HoverSection />
      <KeyboardSection />
      <DragSection />
      <DialogSection />
      <UploadSection />
      <NavSection />
    </main>
  );
}