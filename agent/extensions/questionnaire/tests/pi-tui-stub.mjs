/** Minimal stand-in for @earendil-works/pi-tui used by the questionnaire view tests. */
export const Key = {
	pageUp: "pageUp",
	pageDown: "pageDown",
	escape: "escape",
	enter: "enter",
};

export function isKeyRelease() {
	return false;
}

const ANSI = /\x1b\[[0-9;]*m/g;
export const stripTerminalSequences = (text) => String(text).replace(ANSI, "");
export const visibleWidth = (text) => stripTerminalSequences(text).length;

export function matchesKey(data, key) {
	if (typeof key !== "string") return false;
	const map = {
		up: ["\x1b[A"],
		down: ["\x1b[B"],
		left: ["\x1b[D"],
		right: ["\x1b[C"],
		enter: ["\r", "\n"],
		escape: ["\x1b"],
		tab: ["\t"],
		"shift+tab": ["\x1b[Z"],
		space: [" "],
		backspace: ["\x08", "\x7f"],
		pageUp: ["\x1b[5~"],
		pageDown: ["\x1b[6~"],
		"ctrl+h": ["\x08", "\x1b[104;5u"],
		"ctrl+l": ["\x0c", "\x1b[108;5u"],
		"ctrl+j": ["\n", "\x1b[106;5u"],
		"ctrl+k": ["\x0b", "\x1b[107;5u"],
	};
	return (map[key] ?? []).includes(data);
}

export class Container {
	children = [];
	addChild(child) {
		this.children.push(child);
		return child;
	}
	invalidate() {
		for (const child of this.children) child.invalidate?.();
	}
	render(width) {
		return this.children.flatMap((child) => child.render(width));
	}
	handleInput(data) {
		for (const child of this.children) child.handleInput?.(data);
	}
	handleMouse() {
		return undefined;
	}
}

export class MouseRegion {
	constructor(child, onPointer) {
		this.child = child;
		this.onPointer = onPointer;
	}
	render(width) {
		return this.child.render(width);
	}
	invalidate() {
		this.child.invalidate?.();
	}
	handleMouse(event) {
		return this.onPointer?.(event);
	}
}

export class Text {
	constructor(text, padX = 0, padY = 0) {
		this.text = String(text);
		this.padX = padX;
		this.padY = padY;
	}
	invalidate() {}
	render(width) {
		const max = Math.max(1, width - this.padX * 2);
		const lines = [];
		const indent = " ".repeat(this.padX);
		for (let i = 0; i < this.padY; i++) lines.push("");
		for (const raw of this.text.split("\n")) {
			if (raw.length === 0) {
				lines.push(indent);
				continue;
			}
			for (let i = 0; i < raw.length; i += max) lines.push(indent + raw.slice(i, i + max));
		}
		for (let i = 0; i < this.padY; i++) lines.push("");
		return lines;
	}
}

export class Input {
	value = "";
	focused = false;
	constructor(_options) {}
	getValue() {
		return this.value;
	}
	setValue(value) {
		this.value = String(value);
	}
	invalidate() {}
	render() {
		return [`${this.focused ? "> " : "  "}${this.value}`];
	}
	handleInput(data) {
		if (data === "\x1b[F") return;
		if (data === "\x08" || data === "\x7f") {
			this.value = this.value.slice(0, -1);
			return;
		}
		if (data === "\r" || data === "\n" || data === "\t") return;
		if (data.length === 1) this.value += data;
	}
}
