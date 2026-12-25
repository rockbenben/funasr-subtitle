// 配色守护：屏上文字与色板的对比度必须达 WCAG AA，改色板时这里会红。
// 用法：npm run check:contrast （Node 直接跑 .ts，无需构建）
import { readFileSync } from "node:fs";
import { STUDIO, studioTheme } from "../src/theme.ts";

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.7152 * 0 + 0.0722 * b;
};
const over = (fg, a, bg) => fg.map((v, i) => v * a + bg[i] * (1 - a));
const ratio = (f, b) => {
  const L1 = lum(f);
  const L2 = lum(b);
  return Math.round(((Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)) * 100) / 100;
};
const parseCss = (c) => {
  const m = /rgba?\(([^)]+)\)/.exec(c);
  if (m) {
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(parseFloat);
    return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
  }
  if (c.startsWith("#")) return { rgb: hex(c), a: 1 };
  throw new Error("读不出颜色：" + c);
};

const token = studioTheme.token ?? {};
const comp = studioTheme.components ?? {};
const container = hex(token.colorBgContainer ?? STUDIO.container);
const page = hex(token.colorBgBase ?? STUDIO.bg);

const CASES = [
  ["正文 on 白色舞台", token.colorText, container, 4.5],
  ["次要文字 on 白色舞台", token.colorTextSecondary, container, 4.5],
  ["占位符 on 白色舞台", token.colorTextPlaceholder, container, 4.5],
  ["主键文字 on 钴蓝主钮", comp.Button?.primaryColor, hex(STUDIO.accent), 4.5],
  ["步骤序号 on 完成圆底", comp.Steps?.colorTextLightSolid, hex(STUDIO.accent), 4.5],
  ["分段选中文字 on 白底胶囊", comp.Segmented?.itemSelectedColor, hex(comp.Segmented?.itemSelectedBg ?? "#FFFFFF"), 4.5],
  ["时间码 on 白色舞台", STUDIO.accent, container, 4.5],
  ["破坏性操作悬停红 on 浅灰页底", STUDIO.rec, page, 4.5],
  ["filled 主钮前景 on 淡蓝底", STUDIO.accent, hex(STUDIO.accentTint), 4.5],
  ["独立悬浮字幕当前句 on 影院深底", STUDIO.pipText, hex(STUDIO.pipBg), 4.5],
  ["独立悬浮字幕上文与状态 on 影院深底", STUDIO.pipDim, hex(STUDIO.pipBg), 4.5],
];

const css = readFileSync(new URL("../src/studio.css", import.meta.url), "utf8");

const fails = [];
const lines = [];

for (const [name, re] of [
  ["filled 主钮主色规则", /\.ant-btn-color-primary\.ant-btn-variant-filled\s*\{\s*color:\s*var\(--accent\)/],
  ["正文链接主色规则", /\.ant-typography a\s*\{\s*color:\s*var\(--accent\)/],
]) {
  if (!re.test(css)) fails.push(`studio.css 里找不到「${name}」`);
  else lines.push(`  ok     —      ${name}在`);
}

for (const [name, fgRaw, bg, need] of CASES) {
  if (!fgRaw) {
    fails.push(`${name}: 主题里没有这个色（token 漏了）`);
    continue;
  }
  const fg = parseCss(String(fgRaw));
  const composited = over(fg.rgb, fg.a, bg);
  const r = ratio(composited, bg);
  lines.push(`  ${r >= need ? "ok  " : "FAIL"} ${String(r).padStart(6)}:1 (≥${need})  ${name}`);
  if (r < need) fails.push(`${name} 只有 ${r}:1，要求 ≥${need}:1`);
}

{
  if (!/\.ant-btn:focus-visible[\s\S]{0,240}outline:\s*2px solid var\(--accent\)(\s*!important)?/.test(css)) {
    fails.push("studio.css 里找不到 :focus-visible 的钴蓝描边规则");
  } else {
    const r = ratio(hex(STUDIO.accent), container);
    lines.push(`  ${r >= 3 ? "ok  " : "FAIL"} ${String(r).padStart(6)}:1 (≥3)    键盘焦点环 on 白色舞台`);
    if (r < 3) fails.push(`焦点环只有 ${r}:1，键盘用户看不见（要求 ≥3:1）`);
  }
}

if (token.colorTextDescription !== token.colorTextSecondary) {
  fails.push("colorTextDescription 与 colorTextSecondary 不一致：Text type=\"secondary\" 会走前者");
} else {
  lines.push("  ok     —      Text type=\"secondary\" 的 token 已接上");
}

console.log(lines.join("\n"));
if (fails.length) {
  console.error("\n配色守护失败：\n" + fails.map((f) => "  - " + f).join("\n"));
  process.exit(1);
}
console.log("\n配色守护通过：" + (CASES.length + 2) + " 项");
