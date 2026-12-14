// Only the strings required by the standalone Tier0 controls.
import { tr } from "./i18n"

const strings: Record<string, () => string> = {
  "ui.common.close": () => tr("关闭", "Close"),
  "ui.sidebar.title": () => tr("导航", "Navigation"),
  "ui.sidebar.toggle": () => tr("展开或收起导航", "Toggle navigation"),
  "ui.sidebar.mobileDesc": () => tr("选择视图与推理实例", "Select a view and inference session"),
}
export const useTranslations = () => (key: string) => strings[key]?.() || key
