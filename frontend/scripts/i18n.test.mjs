import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveLocale, setLocale, localize, t } from "../src/i18n.ts";
import { messages } from "../src/messages.ts";
import { languageLabel, shortModelName } from "../src/format.ts";

test("saved choice wins, unknown locales fall back to Simplified Chinese", () => {
  assert.equal(resolveLocale("zh-Hans", "en-GB"), "zh-Hans");
  assert.equal(resolveLocale("invalid", "en-US"), "en");
  for (const lang of ["zh-Hant", "zh-TW", "zh-HK", "zh-MO"]) {
    assert.equal(resolveLocale(null, lang), "zh-Hant");
  }
  assert.equal(resolveLocale(null, "fr"), "zh-Hans");
});

test("all translations have matching placeholders", () => {
  const tokens = (text) => (text.match(/\{\d+\}/g) ?? []).sort();
  for (const [key, translations] of Object.entries(messages)) {
    assert.equal(translations.length, 2);
    for (const value of translations) {
      assert.ok(value.trim(), key);
      assert.deepEqual(tokens(value), tokens(key), key);
    }
  }
});

test("all media decode errors have translations", () => {
  const source = readFileSync(new URL("../../backend/app/media/decode.py", import.meta.url), "utf8");
  const errors = Array.from(source.matchAll(/raise DecodeError\(\s*"([^"]+)"/g), (match) => match[1]);
  assert.ok(errors.includes("这个视频里没有音频轨道，无法转写字幕"));
  for (const error of errors) assert.ok(Object.hasOwn(messages, error), error);
});

test("locale changes update labels without altering substitutions or diagnostics", () => {
  setLocale("en");
  assert.equal(languageLabel("zh"), "Chinese");
  assert.equal(t("取消 {0}", "取消{1}.wav"), "Cancel 取消{1}.wav");
  assert.equal(shortModelName({ name: "Paraformer 实时版（中文）" }), "Paraformer Live");
  assert.equal(localize("字幕内容不能为空。"), "Subtitles cannot be empty.");
  assert.equal(localize("ffmpeg: 123"), "ffmpeg: 123");
  setLocale("zh-Hant");
  assert.equal(t("实时字幕"), "即時字幕");
  assert.equal(languageLabel("en"), "英語");
  setLocale("zh-Hans");
  assert.equal(t("实时字幕"), "实时字幕");
});
