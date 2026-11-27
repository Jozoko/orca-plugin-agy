// Minimal ambient Node.js built-in declarations for zero-dependency strict `tsc --noEmit`
// alongside Orca's generated `.orca/types/tsconfig.json` (which pins `types` to Orca packages).

declare namespace NodeJS {
  type Platform =
    | 'aix'
    | 'android'
    | 'darwin'
    | 'freebsd'
    | 'haiku'
    | 'linux'
    | 'openbsd'
    | 'sunos'
    | 'win32'
    | 'cygwin'
    | 'netbsd';

  interface ProcessEnv {
    [key: string]: string | undefined;
  }

  interface ErrnoException extends Error {
    errno?: number;
    code?: string;
    path?: string;
    syscall?: string;
  }

  interface ReadableStream {
    setEncoding(encoding: string): this;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    resume(): this;
    pause(): this;
  }

  interface WritableStream {
    write(chunk: string | Uint8Array, encoding?: string): boolean;
    end(cb?: () => void): this;
    end(chunk?: string | Uint8Array, cb?: () => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
  }
}

interface Buffer extends Uint8Array<ArrayBuffer> {
  toString(encoding?: string, start?: number, end?: number): string;
  subarray(begin?: number, end?: number): Buffer;
  indexOf(value: string | number | Uint8Array, byteOffset?: number, encoding?: string): number;
  equals(otherBuffer: Uint8Array): boolean;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
}

interface BufferConstructor {
  from(value: string, encoding?: string): Buffer;
  from(value: ArrayBufferLike | ArrayLike<number> | Uint8Array): Buffer;
  alloc(size: number, fill?: string | Uint8Array | number, encoding?: string): Buffer;
  allocUnsafe(size: number): Buffer;
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
  byteLength(string: string | ArrayBufferView | ArrayBuffer, encoding?: string): number;
  isBuffer(obj: unknown): obj is Buffer;
}

declare var Buffer: BufferConstructor;

interface NodeProcess {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly argv: string[];
  readonly execPath: string;
  readonly version: string;
  exitCode?: number | string | null;
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  cwd(): string;
  exit(code?: number): never;
  on(event: string, listener: (...args: any[]) => void): this;
}

declare var process: NodeProcess;

declare module 'node:process' {
  const proc: NodeProcess;
  export default proc;
  export const platform: NodeJS.Platform;
  export const env: NodeJS.ProcessEnv;
  export const argv: string[];
  export const execPath: string;
  export const cwd: () => string;
}

declare module 'node:os' {
  export function homedir(): string;
  export function tmpdir(): string;
  export function platform(): NodeJS.Platform;
  const osDefault: {
    homedir: typeof homedir;
    tmpdir: typeof tmpdir;
    platform: typeof platform;
  };
  export default osDefault;
}

declare module 'node:path' {
  export const sep: string;
  export const delimiter: string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, suffix?: string): string;
  export function extname(p: string): string;
  export function relative(from: string, to: string): string;
  export function normalize(p: string): string;
  export function isAbsolute(p: string): boolean;
  export const posix: {
    join(...paths: string[]): string;
    normalize(p: string): string;
  };
  export const win32: {
    join(...paths: string[]): string;
    normalize(p: string): string;
  };
  const pathDefault: {
    sep: string;
    delimiter: string;
    join: typeof join;
    resolve: typeof resolve;
    dirname: typeof dirname;
    basename: typeof basename;
    extname: typeof extname;
    relative: typeof relative;
    normalize: typeof normalize;
    isAbsolute: typeof isAbsolute;
    posix: typeof posix;
    win32: typeof win32;
  };
  export default pathDefault;
}

declare module 'node:fs' {
  export interface Stats {
    size: number;
    mtimeMs: number;
    ino: number;
    dev: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }
  export interface Dirent {
    name: string;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }
  export function existsSync(p: string): boolean;
  export function realpathSync(p: string): string;
  export function readFileSync(p: string, encoding: string): string;
  export function readFileSync(p: string): Buffer;
  export function statSync(p: string): Stats;
  export function readdirSync(p: string, options: { withFileTypes: true }): Dirent[];
  export function readdirSync(p: string): string[];
}

declare module 'node:fs/promises' {
  import type { Dirent, Stats } from 'node:fs';
  export interface FileHandle {
    read<TBuffer extends Uint8Array>(
      buffer: TBuffer,
      offset?: number | null,
      length?: number | null,
      position?: number | null,
    ): Promise<{ bytesRead: number; buffer: TBuffer }>;
    stat(): Promise<Stats>;
    close(): Promise<void>;
  }
  export function access(p: string, mode?: number): Promise<void>;
  export function stat(p: string): Promise<Stats>;
  export function lstat(p: string): Promise<Stats>;
  export function realpath(p: string): Promise<string>;
  export function open(p: string, flags?: string | number): Promise<FileHandle>;
  export function readFile(p: string, encoding: 'utf8' | 'utf-8' | 'latin1'): Promise<string>;
  export function readFile(p: string, options: { encoding: string }): Promise<string>;
  export function readFile(p: string): Promise<Buffer>;
  export function writeFile(
    p: string,
    data: string | Uint8Array,
    options?: string | { encoding?: string; mode?: number; flag?: string },
  ): Promise<void>;
  export function appendFile(
    p: string,
    data: string | Uint8Array,
    options?: string | { encoding?: string },
  ): Promise<void>;
  export function mkdir(p: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function rm(p: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  export function unlink(p: string): Promise<void>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function symlink(target: string, p: string, type?: string): Promise<void>;
  export function utimes(p: string, atime: number | Date, mtime: number | Date): Promise<void>;
  export function readdir(p: string, options: { withFileTypes: true }): Promise<Dirent[]>;
  export function readdir(p: string, options?: { withFileTypes?: false }): Promise<string[]>;
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    encoding?: string | null;
    timeout?: number;
    maxBuffer?: number;
    windowsHide?: boolean;
  }
  export interface ExecFileException extends Error {
    code?: number | string | null;
    killed?: boolean;
    signal?: string | null;
    stdout?: string;
    stderr?: string;
  }
  export interface ChildProcess {
    stdin: NodeJS.WritableStream;
    stdout: NodeJS.ReadableStream;
    stderr: NodeJS.ReadableStream;
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
    kill(signal?: string | number): boolean;
  }
  export interface ExecFileFunction {
    (
      file: string,
      args: readonly string[] | null | undefined,
      options: ExecFileOptions,
      callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
    ): ChildProcess;
    (
      file: string,
      args: readonly string[] | null | undefined,
      callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
    ): ChildProcess;
    __promisify__(
      file: string,
      args?: readonly string[] | null,
      options?: ExecFileOptions,
    ): Promise<{ stdout: string; stderr: string }>;
  }
  export const execFile: ExecFileFunction;
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      windowsHide?: boolean;
      stdio?: unknown;
    },
  ): ChildProcess;
}

declare module 'node:util' {
  export function promisify<TCustom extends Function>(fn: { __promisify__: TCustom }): TCustom;
  export function promisify(fn: Function): (...args: any[]) => Promise<any>;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(p: string): URL;
}

declare module 'node:stream' {
  export type Readable = NodeJS.ReadableStream;
  export type Writable = NodeJS.WritableStream;
  export class PassThrough implements NodeJS.ReadableStream, NodeJS.WritableStream {
    setEncoding(encoding: string): this;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    resume(): this;
    pause(): this;
    write(chunk: string | Uint8Array, encoding?: string): boolean;
    end(cb?: () => void): this;
    end(chunk?: string | Uint8Array, cb?: () => void): this;
  }
}

declare module 'node:test' {
  export type TestFn = (t: {
    test(name: string, fn: TestFn): Promise<void> | void;
    after(fn: () => Promise<void> | void): void;
  }) => Promise<void> | void;
  export function test(name: string, fn: TestFn): void;
  export function describe(name: string, fn: () => Promise<void> | void): void;
  export function it(name: string, fn: TestFn): void;
  export function before(fn: () => Promise<void> | void): void;
  export function after(fn: () => Promise<void> | void): void;
  export function beforeEach(fn: () => Promise<void> | void): void;
  export function afterEach(fn: () => Promise<void> | void): void;
}

declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string | Error): asserts value;
  namespace assert {
    function ok(value: unknown, message?: string | Error): asserts value;
    function equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    function strictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    function notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function deepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function match(value: string, regExp: RegExp, message?: string | Error): void;
    function doesNotMatch(value: string, regExp: RegExp, message?: string | Error): void;
    function throws(fn: () => unknown, error?: unknown, message?: string | Error): void;
    function rejects(block: Promise<unknown> | (() => Promise<unknown>), error?: unknown, message?: string | Error): Promise<void>;
    function fail(message?: string | Error): never;
  }
  export default assert;
}
