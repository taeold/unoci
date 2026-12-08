import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "unoci",
		compatibilityDate: "2026-11-01",
		entrypoint: "src/index.ts",
		limits: {
			cpuMs: 30000,
		},
		observability: {
			enabled: true,
		},
		assets: {
			runWorkerFirst: true,
		},
		domains: [
			"unoci.dev",
		],
		env: {
			MAX_LAYER_COMPRESSED_BYTES: bindings.text("157286400"),
			MAX_LAYER_UNPACKED_MIB: bindings.text("384"),
			MAX_IMAGE_UNPACKED_MIB: bindings.text("512"),
			MAX_LAYER_INODES: bindings.text("80000"),
			MAX_LAYERS_PER_IMAGE: bindings.text("20"),
			MAX_REPO_CACHED_LAYERS: bindings.text("50"),
			MAX_TOTAL_CACHED_IMAGES: bindings.text("1000"),
			BUCKET: bindings.r2({
				name: "unoci-layers",
			}),
			ASSETS: bindings.assets(),
		},
	},
});
