import React from "react";
import ReactDOM from "react-dom/client";
import { App as AntApp, ConfigProvider } from "antd";
import enUS from "antd/locale/en_US";
import zhTW from "antd/locale/zh_TW";
import { getLocale, setLocale, type Locale } from "./i18n.ts";
import zhCN from "antd/locale/zh_CN";
import "@fontsource/space-mono/400.css";
import "@fontsource/space-mono/700.css";
import "./studio.css";
import App from "./App";
import { studioTheme } from "./theme";

const packs = { "zh-Hans": zhCN, "zh-Hant": zhTW, en: enUS };

function Studio() {
  const [locale, updateLocale] = React.useState(getLocale);
  React.useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  function changeLocale(next: Locale) {
    setLocale(next);
    updateLocale(next);
  }

  return (
    <ConfigProvider theme={studioTheme} locale={packs[locale]}>
      <AntApp>
        <App locale={locale} onLocaleChange={changeLocale} />
      </AntApp>
    </ConfigProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Studio />
  </React.StrictMode>,
);
