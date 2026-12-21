import * as v from "valibot";
import type { Env } from "../env";
import { withTimeout } from "../store";
import type { BackendActor, BackendCallOptions } from "./types";

const taggedErrorSchema = v.looseObject({
	_tag: v.optional(v.string()),
	message: v.optional(v.string()),
});

const rpcCauseReasonSchema = v.union([
	v.object({ _tag: v.literal("Fail"), error: v.any() }),
	v.object({ _tag: v.literal("Die"), defect: v.any() }),
	v.object({ _tag: v.literal("Interrupt") }),
]);

const rpcExitSchema = v.union([
	v.object({ _tag: v.literal("Success"), value: v.any() }),
	v.object({ _tag: v.literal("Failure"), cause: v.array(rpcCauseReasonSchema) }),
]);

const rpcResponseEnvelopeSchema = v.union([
	v.object({ _tag: v.literal("Defect"), defect: v.any() }),
	v.object({
		_tag: v.literal("Exit"),
		exit: rpcExitSchema,
		requestId: v.union([v.string(), v.number()]),
	}),
]);

type RpcCauseReason = v.InferOutput<typeof rpcCauseReasonSchema>;
type RpcResponseEnvelope = v.InferOutput<typeof rpcResponseEnvelopeSchema>;

export type RpcJsonValue =
	| Array<RpcJsonValue>
	| boolean
	| null
	| number
	| string
	| { [key: string]: RpcJsonValue | undefined };

export type RpcPayload = { [key: string]: RpcJsonValue | undefined };

type RpcRequestEnvelope = {
	_tag: "Request";
	headers: Array<[string, string]>;
	id: string;
	payload: RpcPayload;
	tag: string;
};

export class AmerikRpcError extends Error {
	readonly data: object | string | null | undefined;
	readonly rpcTag: string;
	readonly status?: number;
	readonly tag: string;

	constructor(params: {
		data?: object | string | null;
		message: string;
		rpcTag: string;
		status?: number;
		tag: string;
	}) {
		super(params.message);
		this.name = "AmerikRpcError";
		this.rpcTag = params.rpcTag;
		this.tag = params.tag;
		this.data = params.data;
		this.status = params.status;
	}
}

const decodeRpcFailure = (rpcTag: string, cause: Array<RpcCauseReason>): AmerikRpcError => {
	const fail = cause.find((reason) => reason._tag === "Fail");
	if (fail !== undefined) {
		const parsed = v.safeParse(taggedErrorSchema, fail.error);
		const errorTag = parsed.success && parsed.output._tag ? parsed.output._tag : "RpcFailure";
		const message =
			parsed.success && parsed.output.message && parsed.output.message.length > 0
				? parsed.output.message
				: `amerik_rpc_${rpcTag}_${errorTag}`;
		return new AmerikRpcError({
			data: parsed.success ? parsed.output : undefined,
			message,
			rpcTag,
			tag: errorTag,
		});
	}
	const die = cause.find((reason) => reason._tag === "Die");
	const defect = die?.defect;
	const defectMessage = defect instanceof Error ? defect.message : `amerik_rpc_${rpcTag}_defect`;
	return new AmerikRpcError({
		message: defectMessage,
		rpcTag,
		tag: "Defect",
	});
};

const parseEnvelope = (raw: RpcJsonValue, rpcTag: string): RpcResponseEnvelope => {
	const candidate = Array.isArray(raw) ? raw[0] : raw;
	const parsed = v.safeParse(rpcResponseEnvelopeSchema, candidate);
	if (!parsed.success) {
		throw new AmerikRpcError({
			message: `amerik_rpc_${rpcTag}_invalid_envelope`,
			rpcTag,
			tag: "InvalidEnvelope",
		});
	}
	return parsed.output;
};

export type EffectRpcTransport = {
	call<T>(rpcTag: string, payload?: RpcPayload, opts?: BackendCallOptions): Promise<T>;
};

const resolveServiceToken = (env: Pick<Env, "ADMIN_BOT_TOKEN" | "AMERIK_SERVICE_TOKEN">): string =>
	env.AMERIK_SERVICE_TOKEN?.trim() || env.ADMIN_BOT_TOKEN?.trim() || "";

const resolveRpcUrl = (env: Pick<Env, "AMERIK_API" | "AMERIK_API_URL">): string => {
	if (env.AMERIK_API !== undefined) {
		return "http://api/rpc";
	}
	const base = (env.AMERIK_API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
	return `${base}/rpc`;
};

const buildAuthHeaders = (token: string, actor: BackendActor): Array<[string, string]> => {
	const headers: Array<[string, string]> = [["x-actor", actor]];
	if (token.length > 0) {
		headers.push(["x-service-token", token]);
	}
	return headers;
};

let nextRequestSeq = 1;

export const createEffectRpcTransport = (env: Env, actor: BackendActor): EffectRpcTransport => {
	const call = async <T>(
		rpcTag: string,
		payload: RpcPayload = {},
		opts?: BackendCallOptions,
	): Promise<T> => {
		const token = resolveServiceToken(env);
		const authHeaders = buildAuthHeaders(token, actor);
		const requestHeaders = new Headers({
			accept: "application/json",
			"content-type": "application/json",
		});
		for (const [key, value] of authHeaders) {
			requestHeaders.set(key, value);
		}
		const envelope: RpcRequestEnvelope = {
			_tag: "Request",
			headers: authHeaders,
			id: String(nextRequestSeq++),
			payload,
			tag: rpcTag,
		};
		const url = resolveRpcUrl(env);
		const init: RequestInit = {
			body: JSON.stringify(envelope),
			headers: requestHeaders,
			method: "POST",
			signal: opts?.signal ?? withTimeout(),
		};
		const response =
			env.AMERIK_API !== undefined ? await env.AMERIK_API.fetch(url, init) : await fetch(url, init);
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			throw new AmerikRpcError({
				data: text,
				message: `amerik_rpc_${rpcTag}_http_${response.status}`,
				rpcTag,
				status: response.status,
				tag: "HttpError",
			});
		}
		const rawJson: RpcJsonValue = await response.json();
		const parsed = parseEnvelope(rawJson, rpcTag);
		if (parsed._tag === "Defect") {
			throw new AmerikRpcError({
				message: `amerik_rpc_${rpcTag}_defect`,
				rpcTag,
				tag: "Defect",
			});
		}
		if (parsed.exit._tag === "Failure") {
			throw decodeRpcFailure(rpcTag, parsed.exit.cause);
		}
		// SAFETY: caller matches the RPC contract return shape from @amerik/contracts Api.
		return parsed.exit.value as T;
	};

	return { call };
};
