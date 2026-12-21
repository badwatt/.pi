/** Minimal stand-in for typebox used by the vendored agentmemory bundle. */
const schema = (kind, options) => ({ kind, options });
export const Type = {
	Object: (properties) => schema("object", properties),
	String: (options) => schema("string", options),
	Integer: (options) => schema("integer", options),
	Optional: (inner) => schema("optional", inner),
};
