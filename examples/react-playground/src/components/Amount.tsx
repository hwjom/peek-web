/** 通用组件：节点自身有 EXACT 位置；业务上真正要改的常在父级传参处（看 componentChain） */
export function Amount({ value }: { value: string }) {
  return <strong className="amount">{value}</strong>;
}
