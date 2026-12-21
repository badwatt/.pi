/** Test stand-in for Pi's coding-agent module (envars only calls getAgentDir). */
export function getAgentDir() {
	return process.env.ENVARS_TEST_AGENT_DIR ?? "/nonexistent-agent-dir";
}
