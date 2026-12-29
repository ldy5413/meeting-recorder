import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { inspectPublic } from "./public-sync.mjs";

const repo = "ldy5413/meeting-recorder";
const name = "Meeting-Recorder-Setup.exe";
const root = "a7e9c28ef8fd70798c6c4d80eb7eaba43a1572bc";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", timeout: 600000 });
const api = (route, body) =>
  JSON.parse(
    gh(
      "api",
      `repos/${repo}/${route}`,
      ...(body
        ? [
            "--method",
            route === "releases" ? "POST" : "PATCH",
            ...Object.entries(body).flatMap(([k, v]) => [
              typeof v === "boolean" ? "-F" : "-f",
              `${k}=${v}`,
            ]),
          ]
        : []),
    ),
  );

export function isLatest(tags, tag) {
  return ![...tags.keys()].some(
    (t) => t.localeCompare(tag, "en", { numeric: true }) > 0,
  );
}

export function releaseTarget({ tags, snapshots }, tag, tree) {
  const tagged = tags.get(tag);
  if (tagged && snapshots.get(tagged) !== tree)
    throw new Error("Public tag points to a different snapshot");
  return tagged ?? [...snapshots].find(([, t]) => t === tree)?.[0];
}

export function missingAssets(release, expected) {
  const missing = new Map(expected);
  for (const a of release.assets) {
    if (
      a.state !== "uploaded" ||
      !missing.has(a.name) ||
      a.digest !== `sha256:${missing.get(a.name)}`
    )
      throw new Error(`Unexpected or mismatched asset: ${a.name}`);
    missing.delete(a.name);
  }
  if (!release.draft && missing.size)
    throw new Error("Published release is incomplete; refusing to modify it");
  return [...missing.keys()];
}

// Use gh's local login or the protected CI token. Do not send upstream commit
// metadata to GitHub, even in the release description or asset filenames.
async function publish(tag, installer) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("Expected vX.Y.Z");
  const ref = `refs/tags/${tag}`;
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`);
  const tree = git("rev-parse", `${commit}^{tree}`);
  if (
    process.env.GITLAB_CI &&
    (process.env.CI_COMMIT_TAG !== tag ||
      process.env.CI_COMMIT_SHA !== commit ||
      process.env.CI_COMMIT_REF_PROTECTED !== "true" ||
      !process.env.GH_TOKEN)
  )
    throw new Error(
      "Protected release tag and a dedicated GitHub token required",
    );
  const pkg = JSON.parse(git("show", `${commit}:package.json`));
  const lock = JSON.parse(git("show", `${commit}:package-lock.json`));
  if (
    [pkg.version, lock.version, lock.packages[""].version].some(
      (v) => `v${v}` !== tag,
    )
  )
    throw new Error("Release version mismatch");
  const dir = mkdtempSync(join(tmpdir(), "meeting-gh-release-"));
  try {
    const target = `https://github.com/${repo}.git`;
    const repository = join(dir, "public.git");
    git("init", "--bare", "--quiet", repository);
    let publicCommit, tags;
    // The source pipeline may finish after Windows. Never publish from a
    // moving branch head or create a snapshot in a release job.
    for (let i = 0; i < 21; i++) {
      const state = inspectPublic({
        source: process.cwd(),
        repository,
        target,
        root,
      });
      tags = state.tags;
      publicCommit = releaseTarget(state, tag, tree);
      if (publicCommit || !process.env.GITLAB_CI) break;
      await delay(30000);
    }
    if (!publicCommit)
      throw new Error(
        "No matching verified public snapshot; check github_mirror",
      );
    const file = join(dir, name);
    copyFileSync(installer, file);
    const bytes = readFileSync(file);
    if (bytes.length < 1000000 || bytes.toString("ascii", 0, 2) !== "MZ")
      throw new Error("Invalid installer");
    const digest = sha256(bytes);
    const checksum = `${digest}  ${name}\n`;
    writeFileSync(file + ".sha256", checksum);
    const expected = new Map([
      [name, digest],
      [name + ".sha256", sha256(checksum)],
    ]);
    const find = () => {
      const entries = gh(
        "api",
        "--paginate",
        `repos/${repo}/releases?per_page=100`,
        "--jq",
        `.[] | select(.tag_name == "${tag}") | .id`,
      ).trim();
      if (!entries) return;
      if (!/^\d+$/.test(entries)) throw new Error("Multiple matching releases");
      return api("releases/" + entries);
    };
    let r = find();
    if (!r) {
      if (tags.has(tag)) throw new Error("Tag already exists without release");
      r = api("releases", {
        tag_name: tag,
        target_commitish: publicCommit,
        draft: true,
        name: `Meeting Recorder ${tag}`,
        body: `Windows 11 x64 · ${tag}\n\nDownload ${name} and compare its SHA-256 with the accompanying .sha256 file. This installer is not code-signed.\n\n下载 Windows x64 安装包后，可对照 .sha256 文件校验。此安装包未做代码签名。`,
      });
    }
    if (
      !r ||
      (!r.draft && !tags.has(tag)) ||
      r.prerelease ||
      r.target_commitish !== publicCommit ||
      r.tag_name !== tag
    )
      throw new Error("Wrong release target");
    const missing = missingAssets(r, expected);
    if (missing.length) {
      // The list endpoint used by gh release upload can lag behind creation.
      for (let attempt = 0; attempt < 6; attempt++) {
        if (find()?.id === r.id) break;
        if (attempt === 5)
          throw new Error("Draft is not visible yet; retry the job");
        await delay(2000);
      }
      gh(
        "release",
        "upload",
        tag,
        "--repo",
        repo,
        ...missing.map((n) => join(dir, n)),
      );
      r = api("releases/" + r.id);
      if (missingAssets(r, expected).length)
        throw new Error("Incomplete upload");
    }
    if (r.draft) {
      r = api("releases/" + r.id, {
        draft: false,
        make_latest: String(isLatest(tags, tag)),
      });
    }
    const published = api(`git/ref/tags/${tag}`);
    if (
      r.draft ||
      published.object.sha !== publicCommit ||
      missingAssets(r, expected).length
    )
      throw new Error("Public release verification failed");
    console.log(r.html_url, publicCommit, digest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await publish(process.argv[2], process.argv[3]);
