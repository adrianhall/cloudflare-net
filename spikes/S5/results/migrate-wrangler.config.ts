import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	alias: {
		x: "./src/x.mjs",
	},
	baseDir: "src",
	define: {
		FOO: "\"bar\"",
	},
	findAdditionalModules: true,
	keepNames: true,
	minify: true,
	noBundle: false,
	rules: [
		{
			type: "Data",
			globs: [
				"**/*.bin",
			],
			fallthrough: true,
		},
		{
			type: "CompiledWasm",
			globs: [
				"**/*.wasm",
			],
		},
	],
	tsconfig: "./tsconfig.json",
	build: {
		command: "echo hi",
	},
});
