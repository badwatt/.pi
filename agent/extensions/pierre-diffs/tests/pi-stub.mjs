export class Container {
	children = [];
	addChild(child) { this.children.push(child); return child; }
	clear() { this.children = []; }
	invalidate() { for (const child of this.children) child.invalidate?.(); }
	render(width) { return this.children.flatMap((child) => child.render(width)); }
}
export class Text {
	constructor(text = "") { this.text = String(text); }
	invalidate() {}
	render() { return this.text.split("\n"); }
}
export const settingsLists = [];
export class SettingsList {
	constructor(items, maxVisible, theme, onChange, onCancel) {
		this.items = items;
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.onChange = onChange;
		this.onCancel = onCancel;
		this.capturesViewportInput = true;
		this.handled = [];
		settingsLists.push(this);
	}
	handleInput(data) { this.handled.push(data); if (data === "done") this.onCancel?.(); }
	invalidate() {}
	render(width) { return this.items.map((item) => `${item.label}: ${item.currentValue}`); }
}
export const backgroundAnsi = (color, mode) => `\x1b[48;${mode};${typeof color === "string" ? color : "x"}m`;
export const getCapabilities = () => ({ trueColor: true });
export const mixColors = (a, b, ratio) => `${String(a)}+${String(b)}@${ratio}`;
export const truncateToWidth = (text, width) => String(text).length <= width ? String(text) : String(text).slice(0, width);
export const visibleWidth = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, "").length;
export const wrapTextWithAnsi = (text, width) => {
	const plain = String(text);
	const size = Math.max(1, width);
	const out = [];
	for (let i = 0; i < plain.length; i += size) out.push(plain.slice(i, i + size));
	return out;
};
export const createEditToolDefinition = (cwd) => ({
	name: "edit",
	cwd,
	renderShell: () => ["shell"],
	parameters: {},
});
export const createWriteToolDefinition = (cwd) => ({
	name: "write",
	cwd,
	renderShell: () => ["shell"],
	parameters: {},
});
export const getLanguageFromPath = (path) => {
	if (path.includes(".bad")) return "bad";
	if (path.endsWith(".ts")) return "typescript";
	if (path.endsWith(".md")) return "markdown";
	return undefined;
};
export const getSettingsListTheme = () => ({});
export const highlightCode = (text, language) => {
	if (language === "bad") throw new Error("unsupported language");
	return [`<hl:${language}>${text}</hl>`];
};
export const getAgentDir = () => process.env.PIERRE_TEST_AGENT_DIR || "/tmp/pierre-diffs-test-agent";
