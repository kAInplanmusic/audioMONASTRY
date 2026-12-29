declare module 'jsfive' {
  export class File {
    constructor(data: ArrayBuffer, name: string);
    readonly keys: string[];
    readonly attrs: Record<string, unknown>;
    get(name: string): unknown;
  }
}
