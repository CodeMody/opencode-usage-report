// Minimal bun:sqlite typings for the OpenCode plugin runtime (the server is a
// Bun-compiled binary; bun:sqlite is available to plugin code). The published
// @types coverage is missing, so this shim declares only what index.ts uses.
declare module "bun:sqlite" {
  export interface DatabaseOptions {
    readonly?: boolean
    readOnly?: boolean
    create?: boolean
  }
  export interface Statement {
    all(...params: any[]): any[]
    get(...params: any[]): any
    run(...params: any[]): void
  }
  export class Database {
    constructor(path: string, options?: DatabaseOptions)
    query(sql: string): Statement
    close(): void
  }
}
