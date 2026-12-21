/** Minimal stand-in for @earendil-works/pi-coding-agent used by tests. */
export function getAgentDir() {
	return process.env.QUESTIONNAIRE_TEST_AGENT_DIR ?? "/nonexistent-agent-dir";
}

export class DynamicBorder {
	constructor(color = (text) => text) {
		this.color = color;
	}
	invalidate() {}
	render(width) {
		return [this.color("─".repeat(Math.max(0, width)))];
	}
}
