// Loader hooks (node:module's register()) that swap server/ffmpeg.mjs for a stub
// while a check suite drives the runner through the fake extension.
//
// Why a loader hook and not a seam in the runner: the thing under test is the
// EXACT argument list the runner hands ffmpeg — which scene files, in what order,
// with the source audio mapped or not, with the abort signal attached or not —
// and only the boundary that spawns the binary sees all of that. ESM exports are
// read-only, so the module is replaced at load time instead; nothing in server/
// knows the stub exists.
//
// The stub records every call on `globalThis.__ffmpegStub.calls` and creates the
// output file an encode would have produced (the runner checks it exists). Set
// `globalThis.__ffmpegStub.missing = true` to imitate a machine with no ffmpeg,
// `hang = true` to make the next encode block until its signal aborts, and
// `meta(file)` to shape what inspect() reports per file.
//
// Everything a test needs from the real module (parseProgress, ffmpegPath,
// ffprobePath) is re-exported from it under a `?real` query so the file itself
// still loads once, un-stubbed, for those.

const STUB = (realUrl) => `
export { parseProgress, ffmpegPath, ffprobePath, probe } from ${JSON.stringify(realUrl)};
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const state = () => (globalThis.__ffmpegStub ||= { calls: [], inspected: [] });

export async function run(bin, args, { label = "ffmpeg", signal, onLine } = {}) {
  const s = state();
  const call = { bin, label, args: [...args], hasSignal: Boolean(signal), listFile: "" };
  // The concat demuxer's list file is deleted by the caller right after the run,
  // so the ORDER it names the shots in is only readable here, while it exists.
  const listAt = args.indexOf("concat") > 0 ? args[args.indexOf("-i") + 1] : "";
  if (listAt && existsSync(listAt)) call.listFile = readFileSync(listAt, "utf8");
  s.calls.push(call);
  if (signal?.aborted) throw new Error("cancelled by user");
  if (s.missing) throw new Error("ไม่พบ " + bin + " — รัน \`npm run get-ffmpeg\` หรือใส่ ffmpeg ไว้ใน lib/ffmpeg/");
  if (args.includes("-version")) return { stdout: bin + " version stub-0.0", stderr: "" };
  if (s.hang) {
    s.hang = false;
    await new Promise((_, reject) => {
      if (!signal) return;   // no signal = nothing can ever end this, which is the bug being looked for
      signal.addEventListener("abort", () => reject(new Error("cancelled by user")), { once: true });
    });
  }
  const out = args[args.length - 1];
  writeFileSync(out, Buffer.from("stub-encode:" + args.join(" ")));
  if (onLine) { onLine("out_time_us=1000000"); onLine("progress=end"); }
  return { stdout: "", stderr: "" };
}

export function ffmpeg(args, opts = {}) { return run("ffmpeg", args, { label: "ffmpeg", ...opts }); }

export async function inspect(file, signal) {
  const s = state();
  s.inspected.push({ file, hasSignal: Boolean(signal) });
  if (signal?.aborted) throw new Error("cancelled by user");
  if (!existsSync(file)) throw new Error("ffprobe ล้มเหลว (exit 1)\\n" + file + ": No such file or directory");
  const meta = typeof s.meta === "function" ? (s.meta(file) || {}) : {};
  return { file, duration: 8, width: 720, height: 1280, fps: 24, hasVideo: true, hasAudio: true, sizeBytes: 4, ...meta };
}
`;

export async function load(url, context, nextLoad) {
  if (/\/server\/ffmpeg\.mjs$/.test(url)) {
    return { format: "module", shortCircuit: true, source: STUB(`${url}?real`) };
  }
  return nextLoad(url, context);
}
