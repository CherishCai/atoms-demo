/** 按 ISO 时间升序比较；相等返回 0 以保持稳定排序。 */
export function compareIsoAsc(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** 按 ISO 时间降序比较；相等返回 0 以保持稳定排序。 */
export function compareIsoDesc(a: string, b: string): number {
  return a === b ? 0 : a < b ? 1 : -1;
}

/** 数值升序比较；相等返回 0 以保持稳定排序。 */
export function compareNumberAsc(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** 数值降序比较；相等返回 0 以保持稳定排序。 */
export function compareNumberDesc(a: number, b: number): number {
  return a === b ? 0 : a < b ? 1 : -1;
}

/** 按 `seq` 升序比较（消息 / 任务 / 步骤 / 运行记录共用）。 */
export function compareSeqAsc(a: { seq: number }, b: { seq: number }): number {
  return compareNumberAsc(a.seq, b.seq);
}
