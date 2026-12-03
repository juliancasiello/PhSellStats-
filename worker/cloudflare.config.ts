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
			TURSO_DATABASE_URL: bindings.secret(),
			TURSO_AUTH_TOKEN: bindings.secret(),
			APP_PIN: bindings.secret(),
		},
	},
});
