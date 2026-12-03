import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { JSDOM } from "jsdom";
import { translator } from "../src/locale.ts";

const translate = translator({
  phrases: { Settings: "Cài đặt", "Ask QM in a DM.": "Hỏi QM trong tin nhắn riêng.", Price: "Giá $&" },
  patterns: { "Share {0}": "Chia sẻ {0}", "{0} skills": "{0} kỹ năng", "{0} of {1}": "{1} trong {0}" },
});

test("translates exact phrases, matching across wrapped lines and keeping outer whitespace", () => {
  assert.equal(translate("  Settings \n"), "  Cài đặt \n");
  assert.equal(translate("\n    Ask QM in a\n    DM.\n  "), "\n    Hỏi QM trong tin nhắn riêng.\n  ");
  assert.equal(translate("Price"), "Giá $&");
});

test("fills patterns in the target order and keeps captured user text as written", () => {
  assert.equal(translate("34 skills"), "34 kỹ năng");
  assert.equal(translate("2 of 9"), "9 trong 2");
  assert.equal(translate("Share Settings"), "Chia sẻ Settings");
});

test("leaves unknown text, empty text and inherited object names alone", () => {
  assert.equal(translate("Settings page"), null);
  assert.equal(translate("Share "), null);
  assert.equal(translate("   "), null);
  assert.equal(translate("constructor"), null);
});

test("Vietnamese translates bot and app controls without rewriting bot content", async (t) => {
  const { window } = new JSDOM(
    `<button aria-label="Pin Ops &amp; QA to sidebar">Suggest a bot as I type</button>
     <span data-sheen="Working on">Working on</span>
     <p class="bot-note-text">Working on</p>
     <div class="bot-inline-instructions is-readonly">Fire and forget</div>
     <input class="bot-inline-title" placeholder="Bot name" value="Details">`,
    { url: "https://qm.test/bots/ada/manage", runScripts: "outside-only" },
  );
  t.after(() => window.close());
  window.localStorage.setItem("locale", "vi");
  window.eval(
    buildSync({
      entryPoints: [fileURLToPath(new URL("../src/locale.ts", import.meta.url))],
      bundle: true,
      write: false,
    }).outputFiles[0]!.text,
  );
  const { document } = window;
  const button = document.querySelector("button")!;
  assert.equal(button.textContent, "Gợi ý bot khi tôi nhập");
  assert.equal(button.getAttribute("aria-label"), "Ghim Ops & QA vào thanh bên");
  assert.equal(document.querySelector("[data-sheen]")?.getAttribute("data-sheen"), "Đang xử lý");
  assert.equal(document.querySelector("input")?.placeholder, "Tên bot");
  assert.equal(document.querySelector("input")?.value, "Details");
  assert.equal(document.querySelector(".bot-inline-instructions")?.textContent, "Fire and forget");
  const note = document.querySelector(".bot-note-text")!;
  assert.equal(note.textContent, "Working on");
  note.textContent = "Suggest a bot as I type";
  button.textContent = "Fire and forget (⌘↵)";
  await nextTurn();
  assert.equal(note.textContent, "Suggest a bot as I type");
  assert.equal(button.textContent, "Giao việc tự chạy (⌘↵)");
});
