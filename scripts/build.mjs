import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build } from "esbuild";

if (process.platform === "win32") {
  const output = execFileSync(
    process.env.CARGO || "cargo",
    [
      "build",
      "--manifest-path",
      "native/Cargo.toml",
      "--release",
      "--locked",
      "--bin",
      "meeting-capture",
      "--message-format=json-render-diagnostics",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  // Cargo reports the actual path, including custom target directories and triples.
  const artifact = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(
      (message) =>
        message.reason === "compiler-artifact" &&
        message.target.name === "meeting-capture" &&
        message.executable?.endsWith(".exe"),
    );
  if (!artifact) throw new Error("Cargo did not produce meeting-capture.exe");
  mkdirSync(".local/bundled", { recursive: true });
  copyFileSync(artifact.executable, ".local/bundled/meeting-capture.exe");
  const { packages } = JSON.parse(
    execFileSync(
      process.env.CARGO || "cargo",
      [
        "metadata",
        "--format-version=1",
        "--locked",
        "--offline",
        "--manifest-path",
        "native/Cargo.toml",
      ],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    ),
  );
  const notices = [];
  for (const pkg of packages.filter((p) => p.source)) {
    const names = pkg.license.includes("MIT")
      ? ["LICENSE-MIT"]
      : [pkg.name === "earshot" ? "LICENSE" : "LICENSE.md"];
    if (pkg.license.includes("Unicode-3.0")) names.push("LICENSE-UNICODE");
    notices.push(
      `${pkg.name} ${pkg.version} (${pkg.license})`,
      ...names.map((name) =>
        readFileSync(join(dirname(pkg.manifest_path), name), "utf8"),
      ),
    );
  }
  writeFileSync(".local/bundled/native-licenses.txt", notices.join("\n\n"));
}

await build({
  entryPoints: [
    "electron/main.ts",
    "electron/preload.ts",
    "electron/recording-overlay-preload.ts",
  ],
  outdir: "dist-electron",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  target: "node24",
});
