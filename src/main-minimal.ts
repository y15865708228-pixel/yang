import { Plugin } from "obsidian";

export default class TestPlugin extends Plugin {
  async onload() {
    console.log("Pensea minimal test loaded");
  }
  onunload() {}
}
