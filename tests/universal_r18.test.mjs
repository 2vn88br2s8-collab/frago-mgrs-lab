import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const files = ["src/turn_engine.js", "src/victory.js", "src/ai_commander.js", "src/mission_planner.js", "src/order_queue.js"];
test("owned engine files have no place-name leftovers or implicit northern hemisphere", () => {
  for (const f of files) {
    const src = readFileSync(new URL("../" + f, import.meta.url), "utf8");
    const scan = f === "src/victory.js"
      ? src.replaceAll("HOSTOMEL_AO_PROFILE", "").replaceAll("applyHostomelAoProfile", "").replaceAll("hostomelMeeting", "")
      : src;
    assert.equal(/Гостомел|Hostomel|hostomel/.test(scan), false, f);
    assert.equal(/hemisphere \?\? "N"/.test(src), false, f);
  }
  const victory = readFileSync(new URL("../src/victory.js", import.meta.url), "utf8");
  assert.equal(victory.includes("ключевая местность Гостомеля"), false);
  assert.equal(victory.includes("район аэродрома"), false);
  assert.equal(victory.includes("Профиль Гостомеля"), false);
});
