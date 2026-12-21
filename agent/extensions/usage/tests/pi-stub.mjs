/** Minimal stand-ins for the Pi modules used by the usage UI extension. */
export class DynamicBorder {
	constructor(color = (text) => text) { this.color = color; }
	invalidate() {}
	render(width) { return [this.color("─".repeat(Math.max(0, width)))]; }
}
export const createProvider = (definition) => definition;
export const envApiKeyAuth = (label, envVars) => ({ label, envVars });
export class Container {
	children = [];
	addChild(child) { this.children.push(child); return child; }
	clear() { this.children = []; }
	invalidate() { for (const child of this.children) child.invalidate?.(); }
	render(width) { return this.children.flatMap((child) => typeof child?.render === "function" ? child.render(width) : []); }
	handleInput(data) { for (const child of this.children) child.handleInput?.(data); }
	handleMouse() { return undefined; }
}
export class Text {
	constructor(text = "") { this.text = String(text); }
	setText(text) { this.text = String(text); }
	invalidate() {}
	render() { return this.text.split("\n"); }
}
export class Spacer {
	invalidate() {}
	render() { return [""]; }
}
export class Input {
	value = "";
	focused = false;
	constructor() {}
	getValue() { return this.value; }
	setValue(value) { this.value = String(value); }
	invalidate() {}
	handleInput(data) {
		if (data === "\x7f" || data === "\x08") this.value = this.value.slice(0, -1);
		else if (data.length === 1) this.value += data;
	}
}
