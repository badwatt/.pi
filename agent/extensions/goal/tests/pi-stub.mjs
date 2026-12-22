export class Text {
	constructor(text = "", _x = 0, _y = 0) { this.text = String(text); }
	setText(text) { this.text = String(text); }
	invalidate() {}
	render() { return this.text.split("\n"); }
}
export class Container {
	children = [];
	addChild(child) { this.children.push(child); return child; }
	clear() { this.children = []; }
	invalidate() { for (const child of this.children) child.invalidate?.(); }
	render(width) { return this.children.flatMap((child) => child.render(width)); }
}
export class Markdown extends Text {}
export class Spacer extends Text {
	constructor(lines = 1) { super(Array.from({ length: lines }, () => "").join("\n")); }
}
export class Input {
	value = "";
	focused = false;
	setValue(value) { this.value = String(value); }
	getValue() { return this.value; }
	handleInput(data) { this.value += data; }
	invalidate() {}
	render() { return [this.value]; }
}
export class DynamicBorder extends Text {
	constructor(color = (text) => text) { super(color("─")); }
}
export const getMarkdownTheme = () => ({});
export const defineTool = (definition) => definition;
export const matchesKey = () => false;
export const getKeybindings = () => ({ matches: () => false });
export const isKittyProtocolActive = () => false;
export const parseKey = () => ({ name: "unknown", ctrl: false, alt: false, shift: false });
export class SessionManager {}
export class SettingsManager {}
export const visibleWidth = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, "").length;
export const wrapTextWithAnsi = (text, width) => {
	const plain = String(text);
	const size = Math.max(1, width);
	const out = [];
	for (let index = 0; index < plain.length; index += size) out.push(plain.slice(index, index + size));
	return out.length > 0 ? out : [""];
};
export const truncateToWidth = (text, width) => {
	const plain = String(text);
	return plain.length <= width ? plain : plain.slice(0, Math.max(0, width));
};
export const Type = {
	Object: () => ({}),
	Array: () => ({}),
	String: () => ({}),
	Optional: () => ({}),
	Boolean: () => ({}),
	Number: () => ({}),
	Unsafe: () => ({}),
};
