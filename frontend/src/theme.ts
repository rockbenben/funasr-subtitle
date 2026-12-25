import { theme, type ThemeConfig } from "antd";

// 明亮工作室主题（Daylight Studio）：清爽浅灰画布 + 纯白浮层舞台 + 克制钴蓝主色。
// 等宽字体仅用于时间码与数字，正文走系统 CJK 无衬线。
export const STUDIO = {
  bg: "#F4F5F7",
  bgElevated: "#FFFFFF",
  container: "#FFFFFF",
  border: "#DDE1E8",
  borderSubtle: "#E8EBF0",
  text: "#111827",
  textDim: "#525C6B",
  accent: "#1D4ED8",
  accentSoft: "#2563EB",
  accentTint: "#EFF4FF",
  rec: "#C81E1E",
  ok: "#15803D",
  // 独立悬浮字幕窗（覆盖在网课/视频之上时使用高对比深色影院底）
  pipBg: "#14161A",
  pipText: "#F8FAFC",
  pipDim: "#94A3B8",
};

const CJK_SANS =
  '-apple-system,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC","Hiragino Sans GB",system-ui,sans-serif';
export const MONO = '"Space Mono","SFMono-Regular",Menlo,Consolas,monospace';

export const studioTheme: ThemeConfig = {
  algorithm: theme.defaultAlgorithm,
  token: {
    colorPrimary: STUDIO.accent,
    colorInfo: STUDIO.accent,
    colorError: STUDIO.rec,
    colorSuccess: STUDIO.ok,
    colorBgBase: STUDIO.bg,
    colorBgContainer: STUDIO.container,
    colorBgElevated: STUDIO.bgElevated,
    colorBorder: STUDIO.border,
    colorBorderSecondary: STUDIO.borderSubtle,
    colorText: STUDIO.text,
    colorTextSecondary: STUDIO.textDim,
    colorTextTertiary: STUDIO.textDim,
    colorTextDescription: STUDIO.textDim,
    colorTextPlaceholder: "#6B7280",
    controlOutline: "rgba(29, 78, 216, 0.28)",
    controlOutlineWidth: 2,
    fontFamily: CJK_SANS,
    fontFamilyCode: MONO,
    borderRadius: 10,
    borderRadiusLG: 14,
    wireframe: false,
    controlHeight: 36,
    boxShadow: "0 10px 30px -12px rgba(15, 23, 42, 0.12)",
  },
  components: {
    Button: {
      fontWeight: 600,
      primaryShadow: "0 1px 2px rgba(29, 78, 216, 0.25)",
      defaultShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
      primaryColor: "#FFFFFF",
    },
    Segmented: {
      itemSelectedBg: "#FFFFFF",
      itemSelectedColor: STUDIO.text,
      itemColor: STUDIO.textDim,
      itemHoverColor: STUDIO.text,
      trackBg: "#EAECF0",
      boxShadowTertiary: "0 1px 3px rgba(15, 23, 42, 0.10), 0 1px 1px rgba(15, 23, 42, 0.04)",
    },
    Progress: { defaultColor: STUDIO.accent },
    Steps: { colorPrimary: STUDIO.accent, colorTextLightSolid: "#FFFFFF" },
    Select: { optionSelectedBg: STUDIO.accentTint },
    Input: { activeShadow: "0 0 0 2px rgba(29, 78, 216, 0.16)" },
    Drawer: { colorBgElevated: "#FFFFFF" },
    Dropdown: { colorBgElevated: "#FFFFFF" },
  },
};
