#!/usr/bin/env node
// Copies the version from package.json into the other places that carry it. Runs as the npm `version`
// lifecycle script, after npm has bumped package.json and before it commits and tags, so
// `npm version patch|minor|major` produces one commit and one v* tag with every version in sync.
import { readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

/** Each target is rewritten with a regex so the file's formatting is left untouched. */
const targets = [
  { file: "../.claude-plugin/plugin.json", pattern: /("version":\s*")[^"]+(")/ },
  { file: "../skills/plane/scripts/plane.mjs", pattern: /(export const VERSION = ")[^"]+(")/ },
];

for (const { file, pattern } of targets) {
  const url = new URL(file, import.meta.url);
  const text = readFileSync(url, "utf8");
  if (!pattern.test(text)) throw new Error(`sync-version: no version found in ${file}`);
  writeFileSync(url, text.replace(pattern, `$1${version}$2`));
  console.log(`sync-version: ${file.slice(3)} -> ${version}`);
}
