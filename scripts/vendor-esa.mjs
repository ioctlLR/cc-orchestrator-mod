// Replaces the symlinked `external-subagents` in node_modules with a copy of its package.json, dist/ and
// test/fake-router.ts. ESA's sandbox hides HOME, so a symlink to ../external-subagents is dead inside a
// local-model job, while the repo's root node_modules is bound in (ESA sandbox.dep_dirs). dist/ imports only
// node builtins and relative files, so nothing else is needed. Run ESA's `npm run build` first.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dest = path.join(root, "node_modules", "external-subagents");
const src = fs.realpathSync(path.resolve(root, "..", "external-subagents"));
if (!fs.existsSync(path.join(src, "dist", "index.js"))) {
	console.error(`vendor-esa: ${src}/dist is missing; run \`npm --prefix ${src} run build\` first`);
	process.exit(1);
}
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(path.join(dest, "test"), { recursive: true });
fs.copyFileSync(path.join(src, "package.json"), path.join(dest, "package.json"));
fs.cpSync(path.join(src, "dist"), path.join(dest, "dist"), { recursive: true });
fs.copyFileSync(path.join(src, "test", "fake-router.ts"), path.join(dest, "test", "fake-router.ts"));
console.log(`vendor-esa: copied ${src} (package.json, dist/, test/fake-router.ts) into ${dest}`);
