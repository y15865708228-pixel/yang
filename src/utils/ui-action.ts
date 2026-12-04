import { Notice } from "obsidian";

/** DOM listeners do not wait for promises. Surface a rejected action in the same UI. */
export function uiAction<Args extends unknown[]>(action: (...args: Args) => Promise<unknown>): (...args: Args) => void {
  return (...args) => {
    void action(...args).catch(error => new Notice("操作未完成：" + (error instanceof Error ? error.message : String(error))));
  };
}
