import { spawnSync } from "node:child_process";
import console from "node:console";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (process.env.GITHUB_REF_NAME !== `v${version}`) {
  console.error("The release tag must match the package version.");
  process.exit(1);
}

const check = spawnSync("npm", ["view", `${name}@${version}`, "version", "--json", "--registry=https://registry.npmjs.org"], {
  encoding: "utf8",
  timeout: 60_000,
});

function readJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

const result = readJson(check.stdout);
let publish;
// npm 11 returns a string, npm 12 returns an array.
if (check.status === 0 && [result].flat().includes(version)) {
  console.log("This version is already on npm. Skipping publication.");
  publish = false;
} else if (check.status !== 0 && (result?.error?.code === "E404" || result?.error?.code === "ETARGET")) {
  publish = true;
} else {
  console.error("Could not determine whether the package version already exists on npm.");
  process.exit(1);
}
appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\n`);
