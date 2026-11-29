import assert from "node:assert/strict";
import { test } from "node:test";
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
