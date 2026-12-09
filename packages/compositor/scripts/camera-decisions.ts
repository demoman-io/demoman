// Writes `test/fixtures/camera-decisions.json`: for each saved take in
// `test/fixtures/camera-decisions-takes.ts`, the camera keys `resolvePlan`
// draws, each zoom's pan or return read from those keys, and
// `cameraDecided`. `test/node/camera-decisions-golden.test.ts` compares the
// code with it, so saved takes keep the camera they were saved with.
//
// Made on origin/main at a0be95af, before the renderer stopped deciding pan
// or return. Run it again only when a change to how saved takes draw is
// meant, and say so in the commit. From the repo root:
//
//   pnpm --filter @demoman/scene-schema build
//   pnpm --filter @demoman/compositor exec tsx scripts/camera-decisions.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cameraDecisionTakes,
  decisionsOf,
} from "../test/fixtures/camera-decisions-takes.js";

const out = join(
  import.meta.dirname,
  "..",
  "test",
  "fixtures",
  "camera-decisions.json",
);
const decisions = cameraDecisionTakes().map(decisionsOf);
writeFileSync(out, `${JSON.stringify(decisions, null, 2)}\n`);
for (const take of decisions) {
  console.log(`${take.name}: ${JSON.stringify(take.drawn)}`);
}
console.log(`wrote ${out}`);
