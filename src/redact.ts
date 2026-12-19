// Home-path redaction shared by every surface that can end up in a bug report: `/agy-native doctor` and the structured
// diagnostics attached to a failed turn. One owner, so a new channel cannot quietly ship a weaker guarantee than an
// older one.

import os from "node:os";

/** Replace the user's home directory prefix with `~` so diagnostics can be shared safely. */
export function sanitizePath(p: string, home: string = os.homedir()): string {
	if (!home || !p) return p;
	const norm = p.replace(/\\/g, "/");
	const normHome = home.replace(/\\/g, "/").replace(/\/+$/, "");
	const lower = norm.toLowerCase();
	const lowerHome = normHome.toLowerCase();
	// A prefix match must end at a path boundary, or C:/Users/USER would also redact C:/Users/USERNAME.
	if (lower === lowerHome) return "~";
	if (lower.startsWith(lowerHome) && norm.charAt(normHome.length) === "/") {
		return `~${norm.slice(normHome.length)}`;
	}
	return p;
}

/** Replace every home-prefixed path inside free text (an error message, agy's stderr) with `~`. `sanitizePath` only
 *  redacts a leading prefix; agy names its own files in the middle of a sentence, and those lines are pasted into bug
 *  reports too. Matching is done on a slash-normalized copy, so `C:\\Users\\me` and `C:/Users/me` both redact, while the
 *  returned text keeps its original separators. */
export function sanitizeText(text: string, home: string = os.homedir()): string {
	if (!text || !home) return text;
	const needle = home.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	if (!needle) return text;
	const haystack = text.replace(/\\/g, "/").toLowerCase();
	let out = "";
	let from = 0;
	for (;;) {
		const at = haystack.indexOf(needle, from);
		if (at < 0) return out + text.slice(from);
		const before = at === 0 ? "" : text.charAt(at - 1);
		const after = text.charAt(at + needle.length);
		// A prefix match must end at a path boundary, and start one: C:/Users/USERNAME is not C:/Users/USER.
		const startsSegment = before === "" || !/[A-Za-z0-9._~-]/.test(before);
		const endsSegment = after === "" || after === "/" || after === "\\";
		if (!startsSegment || !endsSegment) {
			out += text.slice(from, at + 1);
			from = at + 1;
			continue;
		}
		out += `${text.slice(from, at)}~`;
		from = at + needle.length;
	}
}

/** Recognisable credential shapes. Deliberately narrow: a value is only replaced when its prefix says what it is, so
 *  ordinary prose and file names survive intact. */
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
	/\b(sk-[A-Za-z0-9_-]{8,})/g,
	/\b(AIza[0-9A-Za-z_-]{20,})/g,
	/\b(ya29\.[0-9A-Za-z_-]{10,})/g,
	/\b(1\/\/?[A-Za-z0-9_-]{20,})/g,
	/\b(4\/0A[A-Za-z0-9_-]{10,})/g,
	/\b(GOCSPX-[A-Za-z0-9_-]{10,})/g,
	/\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
	/\b(gh[pousr]_[A-Za-z0-9]{16,})/g,
	/\b(Bearer\s+[A-Za-z0-9._-]{10,})/gi,
	/\b((?:api[_-]?key|token|secret|password)\s*[=:]\s*)([^\s,;)"]{6,})/gi,
];

/** Replace credential-looking values while keeping the surrounding sentence readable. */
export function redactSecrets(text: string): string {
	if (!text) return text;
	let out = text.replace(/\b(https?:\/\/)[^/?#\s]*@/gi, "$1[redacted]@");
	out = out.replace(/([?&](?:access_token|refresh_token|id_token|token|key|api_key|apikey|client_secret|password|secret)=)[^&#\s]+/gi, "$1<redacted>");
	for (const pattern of SECRET_PATTERNS) {
		out = out.replace(pattern, (...args: unknown[]) => {
			const groups = args.slice(1, -2) as Array<string | undefined>;
			return groups.length >= 2 ? `${groups[0] ?? ""}<redacted>` : "<redacted>";
		});
	}
	return out;
}

/** What a shareable report may carry: no home paths, no credentials. One function so every channel gets both. */
export function redactForReport(text: string, home: string = os.homedir()): string {
	return redactSecrets(sanitizeText(text, home));
}
