/** 循环渲染组件：同一源码位置对应页面上多个实例（MULTIPLE 场景） */
export function StatusTag({ status }: { status: string }) {
  const paid = status === 'paid';
  return (
    <span className={paid ? 'tag tag-paid' : 'tag tag-pending'}>
      {paid ? '已支付' : '待支付'}
    </span>
  );
}
