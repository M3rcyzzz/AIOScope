// Only the strings required by the standalone Tier0 controls.
const strings: Record<string, string> = {
  "ui.common.close": "关闭",
  "ui.sidebar.title": "导航",
  "ui.sidebar.toggle": "展开或收起导航",
  "ui.sidebar.mobileDesc": "选择视图与推理实例",
}
export const useTranslations = () => (key: string) => strings[key] || key
