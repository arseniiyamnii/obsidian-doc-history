import esbuild from "esbuild";
import { builtinModules } from "node:module";
import fs from "node:fs";

const watch = process.argv.includes("--watch");

const css = () => {
	fs.writeFileSync(
		"styles.css",
		fs.readFileSync("node_modules/diff2html/bundles/css/diff2html.min.css", "utf8") + "\n" + fs.readFileSync("src/styles.css", "utf8"),
	);
};

const cssPlugin = { name: "css", setup(b) { b.onEnd(css); } };

const plugin = {
	entryPoints: ["src/main.ts"],
	bundle: true,
	outfile: "main.js",
	format: "cjs",
	platform: "node",
	target: "es2020",
	external: ["obsidian", "electron", ...builtinModules],
	logLevel: "info",
	sourcemap: watch ? "inline" : false,
	plugins: [cssPlugin],
};

const cli = {
	entryPoints: ["src/cli.ts"],
	bundle: true,
	outfile: "dist/doc-history-cli.cjs",
	format: "cjs",
	platform: "node",
	target: "node18",
	banner: { js: "#!/usr/bin/env node" },
	logLevel: "info",
};

if (watch) {
	await (await esbuild.context(plugin)).watch();
	await (await esbuild.context(cli)).watch();
} else {
	await esbuild.build(plugin);
	await esbuild.build(cli);
}
