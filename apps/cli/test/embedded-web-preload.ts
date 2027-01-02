import { plugin } from "bun"

/** Stands in for the module the release build generates, so the standalone entry point runs from source. */
plugin({
  name: "embedded-web",
  setup(build) {
    build.module("integrations:embedded-web", () => ({
      exports: { embeddedWebAssets: [], embeddedWebDigest: "test" },
      loader: "object"
    }))
  }
})
