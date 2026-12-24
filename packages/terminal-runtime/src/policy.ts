/** 前台、后台及交互输入共用的命令分级，仅作审批前检查，隔离由沙箱提供。 */
const DENY: [RegExp, string][] = [
  [/\bsudo\b|\bsu\s/, "不能使用 sudo / su"],
  [/\brm\s+(-\w+\s+)*(\/|~|\$HOME)\/?(\s|$|\*)/, "不能删除根目录或家目录"],
  [/:\(\)\s*\{.*\};\s*:/, "fork 炸弹"],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, "不能下载脚本后直接执行"],
  [/\b(shutdown|reboot|halt|poweroff|mkfs(\.\w+)?)\b|\bdd\s+if=/, "系统级危险命令"],
];

// 只为单条、参数语义明确的查询自动放行。支持执行外部程序或输出到文件的命令走确认。
const READONLY = /^(ls|pwd|cat|head|tail|wc|grep|du|df|stat|which|whoami|uname|echo|printenv|cut|jq|realpath|readlink|basename|dirname|md5sum|sha256sum|shasum|strings|nl|pdfinfo)(?:[ \t]|$)/;
const VERSION_ONLY = /^(?:python3? (?:--version|-V)|(?:node|npm) (?:-v|--version)|pip3? --version)$/;

export function classify(cmd: string): {
  deny?: string;
  readonly: boolean
} {
  for (const [re, why] of DENY) if (re.test(cmd)) return {
    deny: why,
    readonly: false
  };
  // 审批前不解释 shell 语法。管道、换行、展开和重定向统一按可能有副作用处理。
  const shellSyntax = /[\r\n;&|<>()$`\\]/.test(cmd);
  return { readonly: !shellSyntax && (READONLY.test(cmd) || VERSION_ONLY.test(cmd)) };
}
