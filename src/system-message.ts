// agy injects background-task notifications into the model's context as
//   The following is a <SYSTEM_MESSAGE> not actually sent by the user...
//   <SYSTEM_MESSAGE>
//   [Message] timestamp=... sender=... content=...
//   </SYSTEM_MESSAGE>
// and some models (notably Gemini Flash) echo the whole block back as answer text. The filter removes such blocks
// from streamed answer text across chunk boundaries. It sees only prose: stream.ts feeds it the text events of the
// tool-call parser, so tool-call arguments (a file being written that contains the markers) never pass through it.
// A block inside a Markdown code fence is a quote and is kept. An unclosed block is returned at the end, so no model
// text is lost.
// Adapted from EstebanForge/pi-extensions pi-antigravity-bridge src/stream-sanitizer.ts (MIT).

export const SYSTEM_MESSAGE_START = "The following is a <SYSTEM_MESSAGE>";
export const SYSTEM_MESSAGE_END = "</SYSTEM_MESSAGE>";

/** Length of the longest suffix of `text` that is a proper prefix of `marker` (a marker possibly split across chunks). */
function partialMarker(text: string, marker: string): number {
	for (let len = Math.min(text.length, marker.length - 1); len > 0; len--) {
		if (marker.startsWith(text.slice(-len))) return len;
	}
	return 0;
}

interface FenceState {
	inFence: boolean;
	/** The unfinished last line of the text shown so far. */
	line: string;
}

/** Fence state after `text` is appended: a completed line starting with ``` opens or closes a fence. */
function advance(state: FenceState, text: string): FenceState {
	const lines = (state.line + text).split("\n");
	const line = lines.pop() ?? "";
	let inFence = state.inFence;
	for (const done of lines) if (/^\s*```/.test(done)) inFence = !inFence;
	return { inFence, line };
}

export class SystemMessageFilter {
	#buffer = "";
	#suppressed = "";
	#inside = false;
	#emitted = false;
	/** A block just ended: its trailing line breaks are dropped, even when they arrive in later chunks. */
	#dropBreaks = false;
	#fence: FenceState = { inFence: false, line: "" };

	/** Feed one piece of answer text; returns the text to show (possibly empty while a marker may still be forming). */
	push(chunk: string): string {
		if (!chunk) return "";
		this.#buffer += chunk;
		let out = "";
		const show = (text: string): void => {
			out += text;
			this.#fence = advance(this.#fence, text);
		};
		while (this.#buffer) {
			if (this.#dropBreaks) {
				this.#buffer = this.#buffer.replace(/^[\r\n]+/, "");
				if (!this.#buffer) break;
				this.#dropBreaks = false;
			}
			if (!this.#inside) {
				const start = this.#buffer.indexOf(SYSTEM_MESSAGE_START);
				if (start === -1) {
					const keep = partialMarker(this.#buffer, SYSTEM_MESSAGE_START);
					show(this.#buffer.slice(0, this.#buffer.length - keep));
					this.#buffer = this.#buffer.slice(this.#buffer.length - keep);
					break;
				}
				const before = this.#buffer.slice(0, start);
				if (advance(this.#fence, before).inFence) {
					// Quoted inside a code fence: text, not an echo.
					show(before + SYSTEM_MESSAGE_START);
					this.#buffer = this.#buffer.slice(start + SYSTEM_MESSAGE_START.length);
					continue;
				}
				// Text before the block is kept with its line breaks; leading whitespace before a first block is dropped.
				if (this.#emitted || out || before.trim()) show(before);
				this.#suppressed = SYSTEM_MESSAGE_START;
				this.#buffer = this.#buffer.slice(start + SYSTEM_MESSAGE_START.length);
				this.#inside = true;
				continue;
			}
			const end = this.#buffer.indexOf(SYSTEM_MESSAGE_END);
			if (end === -1) {
				const keep = partialMarker(this.#buffer, SYSTEM_MESSAGE_END);
				this.#suppressed += this.#buffer.slice(0, this.#buffer.length - keep);
				this.#buffer = this.#buffer.slice(this.#buffer.length - keep);
				break;
			}
			this.#buffer = this.#buffer.slice(end + SYSTEM_MESSAGE_END.length);
			this.#suppressed = "";
			this.#inside = false;
			this.#dropBreaks = true;
		}
		if (out) this.#emitted = true;
		return out;
	}

	/** End of the text (end of the turn, or a tool call follows): return whatever is still held, including an
	 *  unclosed block. */
	flush(): string {
		const rest = (this.#inside ? this.#suppressed : "") + this.#buffer;
		this.#buffer = "";
		this.#suppressed = "";
		this.#inside = false;
		this.#dropBreaks = false;
		if (rest) {
			this.#emitted = true;
			this.#fence = advance(this.#fence, rest);
		}
		return rest;
	}
}
