// Typed, validated access to compat/matrix.json.
//
// The matrix is data, not policy: it lists the agy versions this package was
// tested against, the oldest version it still supports, versions known to break
// the ACP contract, the ACP protocol version this package speaks and the
// google-antigravity releases the SDK canary was recorded from. Feature
// negotiation (src/compat/features.ts), the doctor command and the offline
// probes all read it through loadMatrix(), so a bad edit fails with one clear
// message instead of a confusing error at first use.
//
// The file itself is JSON and never imported, so editing it needs no rebuild.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MATRIX_SCHEMA = 1;

/** compat/matrix.json lives at the package root, two levels above src/compat/. */
export const DEFAULT_MATRIX_PATH = fileURLToPath(new URL("../../compat/matrix.json", import.meta.url));

/** A version that must not be used. The file may list plain strings (then the
 *  reason is generic) or `{ "version": "1.5.2", "reason": "..." }` objects. */
export interface KnownBadVersion {
	version: string;
	reason: string;
}

export interface AgyMatrix {
	tested: string[];
	minimum: string;
	knownBad: KnownBadVersion[];
}

export interface AcpMatrix {
	protocolVersion: number;
}

export interface SdkMatrix {
	package: string;
	tested: string[];
}

export interface CompatMatrix {
	schema: number;
	agy: AgyMatrix;
	acp: AcpMatrix;
	sdk: SdkMatrix;
}

/** Thrown when compat/matrix.json cannot be read or does not validate. Carries
 *  every issue found, so one run reports all edit mistakes at once. */
export class CompatMatrixError extends Error {
	readonly path: string;
	readonly issues: string[];

	constructor(path: string, issues: string[]) {
		const detail = issues.map((issue) => `  - ${issue}`).join("\n");
		super(
			`compat matrix ${path} is invalid:\n${detail}\n` +
				`Fix ${path} (see UPGRADING.md, "Add a version to the matrix") and run \`npm run check\`.`,
		);
		this.name = "CompatMatrixError";
		this.path = path;
		this.issues = issues;
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const semverShape = /^\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const isVersionString = (value: unknown): value is string =>
	typeof value === "string" && value.trim() !== "" && semverShape.test(value.trim());

const readVersionArray = (value: unknown, label: string, issues: string[]): string[] => {
	if (!Array.isArray(value)) {
		issues.push(`${label} must be an array of version strings`);
		return [];
	}
	const versions: string[] = [];
	for (const [index, entry] of value.entries()) {
		if (!isVersionString(entry)) {
			issues.push(`${label}[${index}] must be a version string such as "1.5.3"`);
			continue;
		}
		versions.push(entry.trim());
	}
	return versions;
};

/** Validate an already-parsed JSON value and return the normalized matrix. */
export function validateMatrix(raw: unknown, path = "<memory>"): CompatMatrix {
	const issues: string[] = [];
	if (!isRecord(raw)) {
		throw new CompatMatrixError(path, ["the top level must be a JSON object"]);
	}
	if (raw.schema !== MATRIX_SCHEMA) {
		issues.push(`schema must be ${MATRIX_SCHEMA} (found ${JSON.stringify(raw.schema)})`);
	}

	const agy = isRecord(raw.agy) ? raw.agy : undefined;
	if (!agy) issues.push("agy must be an object with tested, minimum and knownBad");
	const tested = readVersionArray(agy?.tested, "agy.tested", issues);
	if (agy && Array.isArray(agy.tested) && tested.length === 0) {
		issues.push("agy.tested must list at least one tested version");
	}
	const rawMinimum = agy?.minimum;
	const minimum = isVersionString(rawMinimum) ? rawMinimum.trim() : "";
	if (minimum === "") issues.push(`agy.minimum must be a version string such as "1.5.1"`);
	const knownBadRaw = agy?.knownBad ?? [];
	const knownBad: KnownBadVersion[] = [];
	if (!Array.isArray(knownBadRaw)) {
		issues.push("agy.knownBad must be an array (strings or {version, reason} objects)");
	} else {
		for (const [index, entry] of knownBadRaw.entries()) {
			if (isVersionString(entry)) {
				knownBad.push({ version: entry.trim(), reason: "listed in compat/matrix.json" });
				continue;
			}
			if (!isRecord(entry) || !isVersionString(entry.version)) {
				issues.push(`agy.knownBad[${index}] must be a version string or {version, reason}`);
				continue;
			}
			const reason = typeof entry.reason === "string" && entry.reason.trim() !== "" ? entry.reason.trim() : "listed in compat/matrix.json";
			knownBad.push({ version: entry.version.trim(), reason });
		}
	}

	const acp = isRecord(raw.acp) ? raw.acp : undefined;
	if (!acp) issues.push("acp must be an object with protocolVersion");
	const rawProtocol = acp?.protocolVersion;
	const protocolVersion = typeof rawProtocol === "number" ? rawProtocol : Number.NaN;
	if (!Number.isInteger(protocolVersion) || protocolVersion < 1) {
		issues.push(`acp.protocolVersion must be a positive integer (found ${JSON.stringify(rawProtocol)})`);
	}

	const sdk = isRecord(raw.sdk) ? raw.sdk : undefined;
	if (!sdk) issues.push("sdk must be an object with package and tested");
	const rawSdkPackage = sdk?.package;
	const sdkPackage = typeof rawSdkPackage === "string" ? rawSdkPackage.trim() : "";
	if (sdkPackage === "") {
		issues.push("sdk.package must be a non-empty string such as \"google-antigravity\"");
	}

	const sdkTested = readVersionArray(sdk?.tested, "sdk.tested", issues);
	if (sdk && Array.isArray(sdk.tested) && sdkTested.length === 0) issues.push("sdk.tested must list at least one recorded release");

	if (issues.length > 0) throw new CompatMatrixError(path, issues);

	return {
		schema: MATRIX_SCHEMA,
		agy: { tested, minimum, knownBad },
		acp: { protocolVersion },
		sdk: { package: sdkPackage, tested: sdkTested },
	};
}

/** Read and validate a matrix file. Throws CompatMatrixError with every issue. */
export function loadMatrix(path: string = DEFAULT_MATRIX_PATH): CompatMatrix {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "unknown";
		throw new CompatMatrixError(path, [`cannot read the file (${code})`]);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new CompatMatrixError(path, [`invalid JSON: ${message}`]);
	}
	return validateMatrix(raw, path);
}

let cached: CompatMatrix | undefined;

/** Process-wide matrix (loaded once). */
export function getMatrix(): CompatMatrix {
	cached ??= loadMatrix();
	return cached;
}

/** Drop the memoized matrix (tests and a `--refresh` doctor run). */
export function resetMatrixCache(): void {
	cached = undefined;
}
