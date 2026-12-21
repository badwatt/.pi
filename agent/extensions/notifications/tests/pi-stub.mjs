/** Test stand-ins for Pi modules used by the notifications extension. */
export function getAgentDir() {
	return process.env.NOTIFICATIONS_TEST_AGENT_DIR ?? "/nonexistent-agent-dir";
}

export class Markdown {
	constructor(text, _x, _y, theme) {
		this.text = String(text);
		this.theme = theme;
	}
	render() {
		const theme = this.theme;
		if (theme) {
			// Exercise every theme callback the markdown renderer would call.
			theme.heading(this.text);
			theme.link(this.text);
			theme.linkUrl();
			theme.code(this.text);
			theme.codeBlock(this.text);
			theme.codeBlockBorder();
			theme.quote(this.text);
			theme.quoteBorder();
			theme.hr();
			theme.listBullet();
			theme.bold(this.text);
			theme.italic(this.text);
			theme.strikethrough(this.text);
			theme.underline(this.text);
		}
		return this.text.split("\n");
	}
}
