// The shared setup. Every path is relative to the home folder and is also the item's ID.

export type Mode = 0o644 | 0o755

export interface SharedFile {
  sha256: string
  mode: Mode
}

/** One thing that is applied, kept or held as a whole. */
export type Item =
  | { kind: 'file'; files: { '': SharedFile } }
  | { kind: 'skill'; files: Record<string, SharedFile> }
  /** A link to another item in the same setup. */
  | { kind: 'link'; to: string }

export interface Manifest {
  schema: 1
  /** Random ID of this setup. */
  setup: string
  /** Number of the signing key. A higher one replaces a lost key. */
  key: number
  revision: number
  items: Record<string, Item>
}

/** Reads the verified contents of some of an item's files. Keys are as in `files`. */
export type ReadFiles = (id: string, names: string[]) => Promise<Map<string, Buffer>>

/** Safe to show: never holds file contents. */
export class SyncError extends Error {}
