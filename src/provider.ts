// The pi provider: availability check, model discovery and the stream implementation.
// Structure follows pi-claude-code's provider (same pi-ai createProvider contract), with agy specifics.

import {
	createProvider,
	isModelType,
	type AuthContext,
	type Model,
	type ProviderEnv,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { CONFIG_ENV_NAMES } from "./config.ts";
import { apiIdFor, labelFor, maskEmail, providerIdFor } from "./accounts.ts";
import {
	describeModels,
	DEFAULT_IDS,
	FALLBACK_DESCRIPTORS,
	PROVIDER_ID,
	STATIC_MODELS,
	toPiModels,
	API_ID,
	type ProviderIds,
} from "./model-catalog.ts";
import type { AgyRuntime } from "./runtime.ts";
import { makeStreamAgy } from "./stream.ts";

const SOURCE = "Antigravity (agy)";
/** Reuse a persisted catalog without spawning `agy acp` during routine startup refreshes while it is still fresh. */
export const STORED_CATALOG_FRESH_MS = 24 * 60 * 60 * 1_000;

async function providerEnvironment(ctx: AuthContext): Promise<ProviderEnv | undefined> {
	const env: ProviderEnv = {};
	await Promise.all(
		CONFIG_ENV_NAMES.map(async (name) => {
			const value = await ctx.env(name);
			if (value !== undefined) env[name] = value;
		}),
	);
	return Object.keys(env).length ? env : undefined;
}

export function createAgyProvider(runtime: AgyRuntime) {
	const account = runtime.account;
	const ids: ProviderIds = account
		? { provider: providerIdFor(account), api: apiIdFor(account), nameSuffix: ` · ${labelFor(account)}` }
		: DEFAULT_IDS;
	// Fixed when the provider is registered; a changed sign-in method re-registers the provider (AccountManager).
	const apiKeyMode = runtime.authMode === "api-key";
	const accountName = account
		? `Antigravity · ${labelFor(account)}${apiKeyMode ? " (API key)" : account.email ? ` (${maskEmail(account.email)})` : ""}`
		: apiKeyMode
			? "Antigravity (agy acp, API key)"
			: undefined;
	// A provider registered again (alias rename, account edit) starts from what this account's process already reported,
	// not from the static list: an account on a smaller plan must keep showing only its own models.
	const known = account && runtime.pool.cachedDiscovery ? describeModels(runtime.pool.cachedDiscovery) : [];
	let discoveredIds: Set<string> | undefined = known.length > 0 ? new Set(known.map((descriptor) => descriptor.id)) : undefined;
	const streamAgy = makeStreamAgy(runtime);
	const externalOAuthMarker = () => ({
		type: "oauth" as const,
		access: "agy-external",
		refresh: "agy-external",
		expires: Date.now() + 365 * 24 * 60 * 60 * 1_000,
	});
	const provider = createProvider({
		id: ids.provider,
		name: accountName ?? "Antigravity (agy acp)",
		baseUrl: `process://${ids.api}`,
		auth: {
			apiKey: {
				name: "Antigravity login (agy)",
				// pi WAITS for this during startup and calls it from several places at once, so it must be cheap
				// and must not start agy: the executable exists and no recent real use found agy logged out or too
				// old (a small persisted hint). The handshake happens on first real use, `fetchModels` or the doctor.
				async check({ ctx }) {
					runtime.applyEnv(await providerEnvironment(ctx));
					const { available, reason } = await runtime.availability();
					if (!available) {
						runtime.trace(`provider.check: unavailable (${reason})`);
						return undefined;
					}
					return runtime.authMode === "api-key" ? { type: "api_key", source: `${SOURCE}, Gemini API key` } : { type: "oauth", source: SOURCE };
				},
				async resolve({ ctx, signal }) {
					signal.throwIfAborted();
					runtime.trace("provider.resolve");
					runtime.applyEnv(await providerEnvironment(ctx));
					return { auth: { apiKey: "external-process" }, source: SOURCE }; // scan-allow: fixed placeholder; credentials stay in the external CLI
				},
			},
			// Metadata marker so pi labels list price as subscription-covered. Login and logout belong to agy itself;
			// pi-agy-bridge never reads, stores or forwards Antigravity credentials.
			oauth: {
				name: apiKeyMode ? "Antigravity with a Gemini API key (billed per token)" : "Antigravity subscription (managed by agy)",
				isSubscription: !apiKeyMode,
				async login() {
					throw new Error(
						account
							? `Antigravity manages its own login. Run /agy-bridge login ${account.id} (or /agy-bridge menu) to sign this account in.`
							: "Antigravity manages its own login. Run `agy` in a terminal and sign in; this provider uses it automatically.",
					);
				},
				async refresh(_credential, signal) {
					await runtime.pool.discover(true, signal);
					return externalOAuthMarker();
				},
				async toAuth() {
					return { apiKey: "external-process" }; // scan-allow: fixed placeholder; credentials stay in the external CLI
				},
			},
		},
		models: account ? toPiModels(known.length > 0 ? known : FALLBACK_DESCRIPTORS, runtime.observedWindows, ids) : STATIC_MODELS,
		async fetchModels(context) {
			context.signal.throwIfAborted();
			runtime.trace("provider.fetchModels");
			const discovery = await runtime.pool.discover(Boolean(context.force), context.signal);
			context.signal.throwIfAborted();
			const descriptors = describeModels(discovery);
			return toPiModels(descriptors.length > 0 ? descriptors : FALLBACK_DESCRIPTORS, runtime.observedWindows, ids);
		},
		filterModels(models) {
			const current = discoveredIds;
			return current ? models.filter((model) => current.has(model.id)) : models;
		},
		api: {
			stream: streamAgy,
			streamSimple: streamAgy,
		},
	});
	const baseRefreshModels = provider.refreshModels;
	if (baseRefreshModels) {
		provider.refreshModels = async (context: RefreshModelsContext): Promise<void> => {
			context.signal.throwIfAborted();
			const restored = context.stored
				? context.stored.models.filter((model): model is Model<string> => model.provider === ids.provider && isModelType(model, "chat"))
				: [];
			if (restored.length > 0) {
				let published = false;
				await baseRefreshModels({
					...context,
					allowNetwork: false,
					publish: async (publication) => {
						const ok = await context.publish({
							...publication,
							update: () => {
								publication.update?.();
								discoveredIds = new Set(restored.map((model) => model.id));
							},
						});
						published = ok;
						return ok;
					},
				});
				if (!published) return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			const checkedAt = context.stored?.checkedAt;
			const freshStored =
				restored.length > 0 &&
				// No timestamp means the age is unknown: refresh rather than trust it forever.
				typeof checkedAt === "number" &&
				Number.isFinite(checkedAt) &&
				Date.now() - checkedAt < STORED_CATALOG_FRESH_MS;
			if (!context.force && freshStored) {
				runtime.trace("provider.refreshModels: using fresh stored catalog");
				return;
			}
			await baseRefreshModels({
				...context,
				stored: undefined,
				publish: async (publication) => {
					const persisted = publication.persist?.models;
					const nextIds = persisted
						? new Set(persisted.filter((model) => isModelType(model, "chat")).map((model) => model.id))
						: undefined;
					return context.publish({
						...publication,
						update: () => {
							publication.update?.();
							if (nextIds) discoveredIds = nextIds;
						},
					});
				},
			});
		};
	}
	return provider;
}

export { API_ID, PROVIDER_ID };
