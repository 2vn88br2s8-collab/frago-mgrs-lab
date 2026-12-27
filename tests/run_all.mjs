import * as mgrs from "./mgrs.test.mjs";
import * as physics from "./physics.test.mjs";
import * as soldier from "./soldier.test.mjs";
import { summarize } from "./harness.mjs";

mgrs.run();
physics.run();
soldier.run();

const { results, passed, failed, total } = summarize();
let suite = "";
for (const r of results) {
  if (r.suite !== suite) { suite = r.suite; console.log(`\n[${suite}]`); }
  console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 4).map((l) => "        " + l).join("\n"));
}
console.log(`\nИтого: ${passed}/${total} пройдено, ${failed} провалено`);
process.exit(failed ? 1 : 0);
