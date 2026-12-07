// Only the desktop backup adapter uses Node. Keep browser typings unchanged elsewhere.
declare module "fs/promises" {
  export function realpath(path: string): Promise<string>;
  export function mkdir(path: string, options: { recursive: true; mode: number }): Promise<string | undefined>;
  export function readdir(path: string): Promise<string[]>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function writeFile(path: string, text: string, options: { encoding: "utf8"; flag: "wx"; mode: number }): Promise<void>;
  export function rename(from: string, to: string): Promise<void>;
}
declare module "os" {
  export function homedir(): string;
  export function platform(): string;
}
declare module "path" {
  export const sep: string;
  export function join(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function isAbsolute(path: string): boolean;
  export function resolve(...parts: string[]): string;
  export function dirname(path: string): string;
}
