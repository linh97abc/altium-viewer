declare module 'occt-import-js' {
  interface OcctMesh {
    color?: number[]
    brep_faces?: { first: number; last: number; color: number[] | null }[]
    attributes: { position: { array: number[] }; normal?: { array: number[] } }
    index: { array: number[] }
  }
  interface Occt {
    ReadStepFile(content: Uint8Array, params: object | null): { success: boolean; meshes: OcctMesh[] }
  }
  export default function occtimportjs(options?: { locateFile?: (path: string) => string }): Promise<Occt>
}
