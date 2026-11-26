// 拾光记 · 设置面板版式
// 页面产物由模板生成，这里只核"排出来之后长什么样"的硬规矩：
// 一、两态开关一律「关」在前「开」在后（11 处开关不能又改回各写各的）；
// 二、设置分组带着 data-sec 标号，导航锚点才找得到；
// 三、顶部导航的四个锚点与分组标号对得上。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const html = fs.readFileSync(path.resolve("ui/panel.html"), "utf8");

function readSwitches(source) {
  const blocks = [...source.matchAll(/<div class="seg[^"]*" id="([^"]+)"[^>]*>([\s\S]*?)<\/div>/g)];
  const rows = [];
  for (const [, id, inner] of blocks) {
    const vals = [...inner.matchAll(/data-val="(true|false)"/g)].map((m) => m[1]);
    if (vals.length === 2) rows.push({ id, vals });
  }
  return rows;
}

test("设置页：两态开关一律「关」在前、「开」在后", () => {
  const switches = readSwitches(html);
  assert.ok(switches.length >= 10, `认出来的两态开关只有 ${switches.length} 个，模板结构可能变了`);
  const wrong = switches.filter((s) => s.vals[0] !== "false").map((s) => s.id);
  assert.deepEqual(wrong, [], `这些开关不是「关|开」的顺序：${wrong.join("、")}`);
});

test("设置页：开/关都用滑动开关，且自带状态初值", () => {
  const switches = [...html.matchAll(/class="seg seg-switch" id="([^"]+)" data-on="(true|false)"/g)];
  assert.ok(switches.length >= 10, `滑动开关只有 ${switches.length} 个，可能有人又改回两个胶囊按钮了`);
  const ids = switches.map((m) => m[1]);
  for (const id of ["injection-enabled-seg", "weather-seg", "weather-alert-seg", "period-seg"]) {
    assert.ok(ids.includes(id), `${id} 不是滑动开关`);
  }
  // 滑块位置靠容器的 data-on 决定，点完必须跟着变，否则看着按了没反应
  assert.match(html, /seg\.classList\.contains\('seg-switch'\)/, "缺 data-on 同步，点了滑块不会动");
});

test("设置页：每个分组都带 data-sec 标号，页签按钮能对上", () => {
  const secs = [...html.matchAll(/class="set-group[^"]*"[^>]*data-sec="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(secs.includes("context"), "情境注入组缺 data-sec");
  assert.ok(secs.includes("weather"), "天气组缺 data-sec");
  assert.ok(secs.includes("summary"), "做册组缺 data-sec");
  assert.ok(secs.includes("life"), "生活组缺 data-sec");

  const targets = [...html.matchAll(/class="set-nav-btn[^"]*" data-target="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(targets, ["context", "weather", "summary", "life"]);
  for (const target of targets) {
    assert.ok(secs.includes(target), `导航锚点 ${target} 找不到对应的分组`);
  }
});

test("设置页：四个页签各自只挂自己的分组，没有分组被漏掉", () => {
  const secs = [...html.matchAll(/class="set-group[^"]*"[^>]*data-sec="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(secs.length >= 6, `认出来的设置分组只有 ${secs.length} 个`);

  const mapMatch = html.match(/var SET_TAB_GROUPS = \{([\s\S]*?)\};/);
  assert.ok(mapMatch, "缺页签分组映射 SET_TAB_GROUPS");
  const mapped = [...mapMatch[1].matchAll(/'(context|weather|summary|model|life|festival|feedback|legacy)'/g)].map((m) => m[1]);
  for (const sec of secs) {
    assert.ok(mapped.includes(sec), `分组 ${sec} 不属于任何页签，切过去永远看不到`);
  }

  const targets = [...html.matchAll(/class="set-nav-btn[^"]*" data-target="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(targets, ["context", "weather", "summary", "life"]);
  // 页签只切显隐，不该再有滚动排序那一套
  assert.doesNotMatch(html, /jumpToSetSection/, "还留着旧的滚动跳转实现");
  assert.doesNotMatch(html, /\.set-group\[data-sec="context"\] \{ order:/, "还在用 order 排视觉次序");
});