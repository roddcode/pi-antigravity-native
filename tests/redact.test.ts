import test from "node:test";
import assert from "node:assert/strict";
import { redactForReport, redactSecrets } from "../src/redact.ts";

test("redaction: hides Google token shapes, URL credentials and credential query values", () => {
	const text =
		"ya29.abc1234567890 1//refreshTokenValue1234567890 4/0Aauthorizationcode123 GOCSPX-clientSecret123 " +
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123 " +
		"https://user:pass@example.test/path?access_token=secretvalue&x=1";
	const redacted = redactSecrets(text);
	for (const secret of ["ya29.abc1234567890", "1//refreshTokenValue1234567890", "4/0Aauthorizationcode123", "GOCSPX-clientSecret123", "user:pass", "access_token=secretvalue"]) {
		assert.equal(redacted.includes(secret), false, `still leaked ${secret}: ${redacted}`);
	}
	assert.ok(redacted.includes("https://[redacted]@example.test/path"));
	const home = redactForReport(`C:\\Users\\alice\\project and ${text}`, "C:\\Users\\alice");
	assert.equal(home.includes("alice"), false);
});
