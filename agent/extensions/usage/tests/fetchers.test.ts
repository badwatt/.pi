import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchUsageWithToken } from "../fetchers.ts";

test("fetchUsageWithToken isolates an unknown provider as an error result", async () => {
	const result = await fetchUsageWithToken(
		"not-a-provider" as never,
		"token",
		new AbortController().signal,
		{ endpoints: {} },
	);
	assert.equal(result.session, 0);
	assert.equal(result.weekly, 0);
	assert.match(result.error ?? "", /no usage fetcher for provider not-a-provider/);
});
