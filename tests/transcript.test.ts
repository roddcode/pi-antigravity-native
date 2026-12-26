import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ImageContent, UserMessage } from "@earendil-works/pi-ai";
import { canonicalMessage, closeOpenCalls, hashChain, hashPrompt, serializeHistory, serializeLatest, splitContext } from "../src/transcript.ts";

const IMAGE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	mimeType: "image/png",
};

const mediaOnlyUser = (image: ImageContent = IMAGE, timestamp = 1): UserMessage => ({
	role: "user",
	content: [image],
	timestamp,
});

test("media-only user message: splitContext + serializeLatest yields an image marker prompt and one image", () => {
	const message = mediaOnlyUser();
	const split = splitContext([message]);

	assert.equal(split.history.length, 0);
	assert.equal(split.latest.length, 1);
	assert.equal(split.latest[0], message);

	const latest = serializeLatest(split.latest);
	assert.equal(latest.text, "[image 1]");
	assert.ok(latest.text.trim().length > 0, "the prompt text must not be empty for a media-only turn");
	assert.deepEqual(latest.images, [IMAGE]);
});

test("media-only user message: canonical message and hash chain include the image digest", () => {
	const message = mediaOnlyUser();
	const digest = createHash("sha256").update(`image/png\u0000${IMAGE.data}`, "utf8").digest("hex");
	const canonical = canonicalMessage(message);
	assert.match(canonical, /"t":"image"/);
	assert.ok(canonical.includes(digest), "canonical message must carry the image digest");
	assert.equal(canonicalMessage(mediaOnlyUser(IMAGE, 999)), canonical, "volatile timestamps do not change the digest");

	const otherImage: ImageContent = { ...IMAGE, data: "AAAA" };
	assert.notEqual(canonicalMessage(mediaOnlyUser(otherImage)), canonical, "different image bytes change the digest");

	const parts = { system: "", tools: "[]", model: "gemini-helium", thought: "high", protocol: "test" };
	const chain = hashChain(parts, [message]);
	assert.equal(chain.length, 2);
	assert.deepEqual(hashChain(parts, [mediaOnlyUser(IMAGE, 42)]), chain);
	assert.equal(chain[1], createHash("sha256").update(`${chain[0]}\n${canonical}`, "utf8").digest("hex"));

	const changedChain = hashChain(parts, [mediaOnlyUser(otherImage)]);
	assert.equal(changedChain[0], chain[0], "the request head is unchanged");
	assert.notEqual(changedChain[1], chain[1], "a different image changes the transcript link");
});

test("media-only user message: hashPrompt covers the built ACP text and image blocks", () => {
	const latest = serializeLatest([mediaOnlyUser()]);
	const prompt = [
		{ type: "text" as const, text: latest.text },
		...latest.images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
	];
	const digest = hashPrompt(prompt);
	assert.match(digest, /^[0-9a-f]{64}$/);
	assert.equal(hashPrompt(prompt), digest);

	const changed = [{ ...prompt[0] }, { ...prompt[1], data: "AAAA" }];
	assert.notEqual(hashPrompt(changed), digest);
});

test("open tool calls: a call without a result is closed as not run, in history and in the next prompt", () => {
	const assistant = (ids: string[]) => ({ role: "assistant", stopReason: "aborted", content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } })) }) as never;
	const result = (id: string) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: `body ${id}` }], isError: false, timestamp: 1 }) as never;
	const user = (content: string) => ({ role: "user", content, timestamp: 1 }) as never;
	const messages = [user("one"), assistant(["a", "b"]), result("a"), user("two"), assistant(["c"]), user("three")];
	const split = splitContext(messages);
	const closed = closeOpenCalls(split.history, split.latest);
	const history = serializeHistory(closed.history);
	assert.match(history, /id="b"[^>]*status="error"/);
	assert.doesNotMatch(history, /id="a"[^>]*status="error"/);
	assert.ok(history.indexOf('id="b"') < history.indexOf("two"), "it is closed before the conversation goes on");
	const latest = serializeLatest(closed.latest).text;
	assert.match(latest, /id="c"[^>]*status="error"/);
	assert.ok(latest.indexOf('id="c"') < latest.indexOf("three"));
	assert.deepEqual([split.history.length, split.latest.length], [5, 1], "Pi's own messages are not changed");

	const complete = splitContext([user("one"), assistant(["a"]), result("a")]);
	assert.deepEqual(closeOpenCalls(complete.history, complete.latest), { history: complete.history, latest: complete.latest });
});
