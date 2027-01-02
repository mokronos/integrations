declare module "integrations:embedded-web" {
  export interface EmbeddedWebAsset {
    readonly path: string
    readonly source: string
  }

  export const embeddedWebAssets: ReadonlyArray<EmbeddedWebAsset>
  /** Names these assets, so each build of the dashboard is unpacked beside the others. */
  export const embeddedWebDigest: string
}
