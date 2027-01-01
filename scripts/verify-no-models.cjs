const fs = require("node:fs");
const path = require("node:path");

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== "win32") return;
  const resources = path.join(context.appOutDir, "resources");
  const capture = fs.statSync(path.join(resources, "meeting-capture.exe"), {
    throwIfNoEntry: false,
  });
  if (!capture?.isFile() || !capture.size)
    throw new Error("Missing or empty packaged resources/meeting-capture.exe");
  const asr = path.join(resources, "local-asr");
  for (const file of fs.readdirSync(asr, { recursive: true })) {
    if (/\.onnx$|\.partial$|(^|[\\/])models([\\/]|$)/i.test(file))
      throw new Error(`Model weights must not enter the installer: ${file}`);
  }
};
