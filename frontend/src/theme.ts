import { theme, type ThemeConfig } from "antd";

// 暖炭灰底 + 单一琥珀强调色；破坏性操作用暗红。
// 等宽字体仅用于时间码与数字，界面正文走系统 CJK 无衬线。
export const STUDIO = {
  bg: "#141210",
  bgElevated: "#1C1915",
  container: "#201C16",
  border: "#3A342B",
  borderSubtle: "#2B2620",
  text: "#ECE4D5",
  textDim: "#A89C86",
  amber: "#E8A33D",
  amberSoft: "#F0BE6E",
  rec: "#E5544B",
  ok: "#7FB069",
};

const CJK_SANS =
  '-apple-system,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC","Hiragino Sans GB",system-ui,sans-serif';
export const MONO = '"Space Mono","SFMono-Regular",Menlo,Consolas,monospace';

export const studioTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: STUDIO.amber,
    colorInfo: STUDIO.amber,
    colorError: STUDIO.rec,
    colorSuccess: STUDIO.ok,
    colorBgBase: STUDIO.bg,
    colorBgContainer: STUDIO.container,
    colorBgElevated: STUDIO.bgElevated,
    colorBorder: STUDIO.border,
    colorBorderSecondary: STUDIO.borderSubtle,
    colorText: STUDIO.text,
    colorTextSecondary: STUDIO.textDim,
    // Typography type="secondary" 读取 colorTextDescription，与 colorTextSecondary 保持一致。
    colorTextTertiary: STUDIO.textDim,
    colorTextDescription: STUDIO.textDim,
    colorTextPlaceholder: "#948976",
    controlOutline: "rgba(232, 163, 61, 0.55)",
    controlOutlineWidth: 2,
    fontFamily: CJK_SANS,
    fontFamilyCode: MONO,
    borderRadius: 10,
    borderRadiusLG: 14,
    wireframe: false,
    controlHeight: 36,
    boxShadow: "0 12px 36px -12px rgba(0, 0, 0, 0.65)",
  },
  components: {
    Button: {
      fontWeight: 600,
      primaryShadow: "none",
      defaultShadow: "none",
      primaryColor: "#1A1610",
    },
    Segmented: {
      itemSelectedBg: STUDIO.amber,
      itemSelectedColor: "#1A1610",
      trackBg: "#1A1713",
    },
    Progress: { defaultColor: STUDIO.amber },
    Steps: { colorPrimary: STUDIO.amber, colorTextLightSolid: "#1A1610" },
    Select: { optionSelectedBg: "rgba(232, 163, 61, 0.16)" },
    Input: { activeShadow: "0 0 0 2px rgba(232, 163, 61, 0.18)" },
    Drawer: { colorBgElevated: "#181512" },
    Dropdown: { colorBgElevated: "#1E1A15" },
  },
};
