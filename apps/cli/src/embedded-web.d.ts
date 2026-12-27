/** Unique to each release executable; `scripts/build-release.ts` writes it in. */
declare const releaseBuild: string

declare module "integrations:embedded-web" {
  export interface EmbeddedWebAsset {
    readonly path: string
    readonly source: string
  }

  export const embeddedWebAssets: ReadonlyArray<EmbeddedWebAsset>
}
