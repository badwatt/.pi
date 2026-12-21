export const visibleWidth = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, "").length;
export const truncateToWidth = (text, width) => {
	const plain = String(text);
	return plain.length <= width ? plain : plain.slice(0, Math.max(0, width));
};
