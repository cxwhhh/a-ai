/**
 * 合并非空类名（原生轻量实现）。
 */
export function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}
