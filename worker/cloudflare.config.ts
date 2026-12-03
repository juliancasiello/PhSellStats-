import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "phsellstats",
		compatibilityDate: "2026-11-23",
		entrypoint,
		assets: {
			runWorkerFirst: true,
		},
		triggers: [triggers.scheduled({ schedule: "*/10 * * * *" })],
		env: {
			ASSETS: bindings.assets("./public"),
			DB: bindings.d1({
				id: "c2f2a631-ab50-4247-92ed-e9223bb174b4",
				name: "phsellstats-db",
			}),
			APP_PIN: bindings.secret(),
		},
	},
});
