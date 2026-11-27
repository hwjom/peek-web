/** 纯逻辑模块：没有 JSX，反向定位应返回 FILE_NOT_IN_MAPPING */
export function formatAmount(cents: number): string {
  return `¥ ${(cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}`;
}

export function isPaid(status: string): boolean {
  return status === 'paid';
}
