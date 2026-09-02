// Print the ffmpeg capability report from the terminal.
//
//   npm run ffmpeg:check
//
// Same data the ⚙ panel shows via POST /api/ffmpeg-check — this is the version
// you can run before starting the app at all. English output, like every other
// terminal-facing script here (see tools/watchdog.mjs).

import { probe } from "../server/ffmpeg.mjs";

const COLOR = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
const green = (s) => (COLOR ? `\x1b[32m${s}\x1b[0m` : s);
const red = (s) => (COLOR ? `\x1b[31m${s}\x1b[0m` : s);
const dim = (s) => (COLOR ? `\x1b[90m${s}\x1b[0m` : s);

const report = await probe();

console.log("");
for (const step of report.steps) {
  const mark = step.ok ? green("  ok  ") : red(" FAIL ");
  console.log(`${mark} ${step.detail.padEnd(28)} ${step.ok ? dim(step.info || "") : red(step.error)}`);
}

console.log("");
if (report.ok) {
  console.log(green(`ffmpeg ready — ${report.version}`));
  console.log(dim(`  from ${report.source}`));
  console.log(dim(`  ${report.bin}`));
} else {
  console.log(red("ffmpeg is not usable"));
  console.log(`  ${report.error}`);
  console.log(dim("\n  Fix any of these ways:"));
  console.log(dim("    npm run get-ffmpeg          fetch a static build into lib/ffmpeg/"));
  console.log(dim("    set GENCLIP_FFMPEG=...      point at your own binary"));
  console.log(dim("    install ffmpeg on PATH"));
}
console.log("");

process.exitCode = report.ok ? 0 : 1;
