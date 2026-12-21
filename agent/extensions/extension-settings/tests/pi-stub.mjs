/** Test stand-in for Pi's coding-agent module (extension-settings only calls getAgentDir). */
export function getAgentDir() {
	return process.env.EXT_SETTINGS_TEST_AGENT_DIR ?? "/nonexistent-agent-dir";
}
