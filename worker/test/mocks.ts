// Mock R2 bucket for testing
import type { Env } from "../src/worker";

export class MockR2Object {
	public size: number;
	public etag: string;
	public httpMetadata: Record<string, string> = {};
	public customMetadata: Record<string, string> = {};
	public range?: { offset: number; length: number };
	public checksums = { toJSON: () => ({}) };
	public version = "";
	public storageClass = "STANDARD";
	public writeHttpMetadata = () => {};

	constructor(
		public key: string,
		public httpEtag: string,
		size: number,
		public uploaded: Date = new Date(),
	) {
		this.size = size;
		this.etag = httpEtag;
	}
}

export class MockR2ObjectBody extends MockR2Object {
	public bodyUsed = false;

	constructor(
		public body: ReadableStream,
		httpEtag: string,
		private content: ArrayBuffer,
		key = "",
		uploaded = new Date(),
	) {
		super(key, httpEtag, content.byteLength, uploaded);
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		this.bodyUsed = true;
		return this.content;
	}

	async text(): Promise<string> {
		this.bodyUsed = true;
		const decoder = new TextDecoder();
		return decoder.decode(this.content);
	}

	async json<T>(): Promise<T> {
		this.bodyUsed = true;
		const textContent = new TextDecoder().decode(this.content);
		try {
			return JSON.parse(textContent) as T;
		} catch (error) {
			throw new SyntaxError(`Invalid mock R2 JSON body: ${String(error)}`);
		}
	}

	async blob(): Promise<Blob> {
		this.bodyUsed = true;
		return new Blob([this.content]);
	}

	async bytes(): Promise<Uint8Array> {
		this.bodyUsed = true;
		return new Uint8Array(this.content);
	}
}

export class MockR2Bucket {
	private objects: Map<
		string,
		{ content: ArrayBuffer; etag: string; uploaded?: Date }
	> = new Map();
	private defaultPageLimit = 1000;

	setPageLimit(limit: number): void {
		this.defaultPageLimit = limit;
	}

	set(key: string, content: string | ArrayBuffer, etag?: string): void {
		const buffer: ArrayBuffer =
			typeof content === "string"
				? (new TextEncoder().encode(content).buffer as ArrayBuffer)
				: content;
		this.objects.set(key, {
			content: buffer,
			etag: etag || `"${Math.random().toString(36).substring(7)}"`,
			uploaded: new Date(),
		});
	}

	async get(key: string): Promise<MockR2ObjectBody | null> {
		const obj = this.objects.get(key);
		if (!obj) return null;

		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(obj.content));
				controller.close();
			},
		});

		return new MockR2ObjectBody(
			stream,
			obj.etag,
			obj.content,
			key,
			obj.uploaded || new Date(),
		);
	}

	async head(key: string): Promise<MockR2Object | null> {
		const obj = this.objects.get(key);
		if (!obj) return null;

		return new MockR2Object(
			key,
			obj.etag,
			obj.content.byteLength,
			obj.uploaded || new Date(),
		);
	}

	async list(options?: {
		prefix?: string;
		delimiter?: string;
		limit?: number;
		cursor?: string;
	}): Promise<
		| {
				objects: Array<{ key: string; size: number; uploaded: Date }>;
				truncated: true;
				cursor: string;
				delimitedPrefixes: string[];
		  }
		| {
				objects: Array<{ key: string; size: number; uploaded: Date }>;
				truncated: false;
				delimitedPrefixes: string[];
		  }
	> {
		const prefix = options?.prefix || "";
		const delimiter = options?.delimiter;
		const limit =
			options?.limit !== undefined
				? Math.min(options.limit, this.defaultPageLimit)
				: this.defaultPageLimit;
		const offset = options?.cursor ? Number(options.cursor) : 0;

		const matchingKeys = Array.from(this.objects.keys())
			.filter((key) => key.startsWith(prefix))
			.sort();

		if (!delimiter) {
			const pageKeys = matchingKeys.slice(offset, offset + limit);
			const objects = pageKeys.map((key) => ({
				key,
				size: this.objects.get(key)!.content.byteLength,
				uploaded: this.objects.get(key)!.uploaded || new Date(),
			}));
			const nextOffset = offset + limit;
			if (nextOffset < matchingKeys.length) {
				return {
					objects,
					truncated: true,
					cursor: String(nextOffset),
					delimitedPrefixes: [],
				};
			}
			return {
				objects,
				truncated: false,
				delimitedPrefixes: [],
			};
		}

		// Handle delimiter (for directory listing)
		const prefixes = new Set<string>();
		const files: Array<{ key: string; size: number; uploaded: Date }> = [];

		for (const key of matchingKeys) {
			const relativePath = key.substring(prefix.length);
			const delimiterIndex = relativePath.indexOf(delimiter);

			if (delimiterIndex >= 0) {
				// This is a "subdirectory"
				const dirPrefix =
					prefix + relativePath.substring(0, delimiterIndex + 1);
				prefixes.add(dirPrefix);
			} else {
				// Includes both files in the current directory and zero-length folder
				// marker objects (key === prefix), matching Cloudflare R2 behavior.
				files.push({
					key,
					size: this.objects.get(key)!.content.byteLength,
					uploaded: this.objects.get(key)!.uploaded || new Date(),
				});
			}
		}

		type PageEntry =
			| {
					kind: "object";
					sortKey: string;
					value: { key: string; size: number; uploaded: Date };
			  }
			| { kind: "prefix"; sortKey: string; value: string };

		const entries: PageEntry[] = [
			...files.map((value) => ({
				kind: "object" as const,
				sortKey: value.key,
				value,
			})),
			...Array.from(prefixes).map((value) => ({
				kind: "prefix" as const,
				sortKey: value,
				value,
			})),
		].sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

		const pageEntries = entries.slice(offset, offset + limit);
		const pageObjects: Array<{ key: string; size: number; uploaded: Date }> =
			[];
		const pagePrefixes: string[] = [];
		for (const entry of pageEntries) {
			if (entry.kind === "object") {
				pageObjects.push(entry.value);
			} else {
				pagePrefixes.push(entry.value);
			}
		}

		const nextOffset = offset + limit;
		if (nextOffset < entries.length) {
			return {
				objects: pageObjects,
				truncated: true,
				cursor: String(nextOffset),
				delimitedPrefixes: pagePrefixes,
			};
		}

		return {
			objects: pageObjects,
			truncated: false,
			delimitedPrefixes: pagePrefixes,
		};
	}

	clear(): void {
		this.objects.clear();
	}

	// Unused R2Bucket methods (required by interface)
	async put(
		_key: string,
		_value: ReadableStream | ArrayBuffer | string,
	): Promise<never> {
		throw new Error("put() not implemented in mock");
	}

	async delete(_keys: string | string[]): Promise<never> {
		throw new Error("delete() not implemented in mock");
	}

	async createMultipartUpload(_key: string): Promise<never> {
		throw new Error("createMultipartUpload() not implemented in mock");
	}

	async resumeMultipartUpload(_key: string, _uploadId: string): Promise<never> {
		throw new Error("resumeMultipartUpload() not implemented in mock");
	}
}

export class MockRateLimiter {
	private limits: Map<string, { count: number; resetAt: number }> = new Map();
	private maxRequests: number;
	private periodSeconds: number;

	constructor(maxRequests = 100, periodSeconds = 60) {
		this.maxRequests = maxRequests;
		this.periodSeconds = periodSeconds;
	}

	async limit(options: { key: string }): Promise<{ success: boolean }> {
		const now = Date.now();
		const limit = this.limits.get(options.key);

		if (!limit || now >= limit.resetAt) {
			// New period or expired
			this.limits.set(options.key, {
				count: 1,
				resetAt: now + this.periodSeconds * 1000,
			});
			return { success: true };
		}

		if (limit.count >= this.maxRequests) {
			return { success: false };
		}

		limit.count++;
		return { success: true };
	}

	// Test helper: manually exceed limit for a key
	setExceeded(key: string): void {
		const now = Date.now();
		this.limits.set(key, {
			count: this.maxRequests + 1,
			resetAt: now + this.periodSeconds * 1000,
		});
	}

	reset(): void {
		this.limits.clear();
	}
}

export interface MockEnv {
	REPO_BUCKET: MockR2Bucket;
	RATE_LIMITER: MockRateLimiter;
	APT_PREFIX: string;
	YUM_PREFIX: string;
	ARCH_PREFIX: string;
	LATEST_MANIFEST: string;
}

export function createMockEnv(): Env {
	return {
		REPO_BUCKET: new MockR2Bucket() as unknown as Env["REPO_BUCKET"],
		RATE_LIMITER: new MockRateLimiter() as unknown as Env["RATE_LIMITER"],
		APT_PREFIX: "aptrepo",
		YUM_PREFIX: "yumrepo",
		ARCH_PREFIX: "archrepo",
		LATEST_MANIFEST: "latest.json",
	};
}

export class MockExecutionContext {
	public props = {};
	private pending: Promise<unknown>[] = [];

	waitUntil(promise: Promise<unknown>): void {
		this.pending.push(promise);
	}

	async flush(): Promise<void> {
		const current = this.pending.splice(0);
		await Promise.all(current);
	}

	passThroughOnException(): void {
		// No-op for tests
	}
}

export class MockCache {
	readonly matchedKeys: string[] = [];
	readonly storedKeys: string[] = [];
	readonly matchedMethods: string[] = [];
	private readonly entries = new Map<string, Response>();

	private key(request: RequestInfo | URL): string {
		return request instanceof Request ? request.url : String(request);
	}

	async match(request: RequestInfo | URL): Promise<Response | undefined> {
		const key = this.key(request);
		this.matchedKeys.push(key);
		this.matchedMethods.push(
			request instanceof Request ? request.method : "GET",
		);
		return this.entries.get(key)?.clone();
	}

	async put(request: RequestInfo | URL, response: Response): Promise<void> {
		const key = this.key(request);
		this.storedKeys.push(key);
		this.entries.set(key, response.clone());
	}
}

export function createMockRequest(url: string, init?: RequestInit): Request {
	return new Request(url, init);
}

// Helper to access mock methods in tests
export function getMockBucket(env: Env): MockR2Bucket {
	return env.REPO_BUCKET as unknown as MockR2Bucket;
}

export function getMockRateLimiter(env: Env): MockRateLimiter {
	return env.RATE_LIMITER as unknown as MockRateLimiter;
}
