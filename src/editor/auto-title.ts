import { App, TFile, normalizePath } from "obsidian";
import { hasEditorConflict } from "../init/templates";
import type { LLMProvider } from "../llm/provider";

const TITLE_SYSTEM = `你是一个文件命名助手。根据笔记内容生成一个简短的中文文件名。

规则：
1. 不超过 20 个字
2. 只返回文件名，不要引号、不要解释、不要标点符号
3. 用中文，必要时可夹带英文缩写
4. 概括核心内容，不要用"关于""对于"等空洞词`;

// 判断是否为默认/无意义文件名
function isGenericName(basename: string): boolean {
	return /^(?:untitled|未命名)(?:[ -]?\d+)?$/i.test(basename) || /^\d+$/.test(basename);
}

// 清理文件名中的非法字符
function sanitizeName(name: string): string {
	return name
		.replace(/[/\\?%*:|"<>\n\r]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.substring(0, 50);
}

export async function autoTitleFile(
	app: App,
	file: TFile,
	provider: LLMProvider,
	eligible?: () => boolean
): Promise<string | null> {
	const originalPath = file.path;
	const current = () => file.path === originalPath && app.vault.getAbstractFileByPath(originalPath) === file && (eligible?.() ?? true);
	const content = await app.vault.read(file);
	const trimmed = content.replace(/^---[\s\S]*?---/, "").trim(); // 去掉 frontmatter

	if (trimmed.length < 20) return null; // 内容太少，不命名

	try {
		if (!current() || hasEditorConflict(app, file, content)) return null;
		const title = await provider.chat(
			[{ role: "user", content: `请为以下笔记内容生成一个文件名：\n\n${trimmed.substring(0, 1000)}` }],
			TITLE_SYSTEM
		);

		const clean = sanitizeName(title);
		if (!clean || clean === sanitizeName(file.basename)) return null;

		const newPath = normalizePath(`${file.parent?.path ? file.parent.path + "/" : ""}${clean}.md`);
		if (app.vault.getAbstractFileByPath(newPath)) return null; // 已存在同名文件

		if (await app.vault.read(file) !== content) return null;
		provider.assertActive?.();
		if (!current() || hasEditorConflict(app, file, content) || app.vault.getAbstractFileByPath(newPath)) return null;
		await app.fileManager.renameFile(file, newPath);
		return clean;
	} catch {
		return null;
	}
}

export { isGenericName };
