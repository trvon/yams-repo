import { describe, it, expect, beforeEach, vi } from "vitest";
import worker from "../src/worker";
import {
	createMockEnv,
	createMockRequest,
	MockCache,
	MockExecutionContext,
	getMockBucket,
} from "./mocks";
import type { Env } from "../src/worker";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObject = any;

function createRawApiRequest(path: string, init?: RequestInit): Request {
	const request = createMockRequest("https://repo.yams.dev/", init);
	Object.defineProperty(request, "url", {
		value: `https://repo.yams.dev${path}`,
	});
	return request;
}

describe("Plugin Registry API", () => {
	let env: Env;
	let ctx: MockExecutionContext;

	beforeEach(() => {
		env = createMockEnv();
		ctx = new MockExecutionContext();
	});

	describe("GET /api/v1/plugins", () => {
		it("should list all available plugins", async () => {
			// Setup plugin manifests
			getMockBucket(env).set(
				"plugins/yams_ghidra/manifest.json",
				JSON.stringify({
					name: "yams_ghidra",
					version: "0.1.0",
					description: "Binary analysis via Ghidra",
				}),
			);
			getMockBucket(env).set(
				"plugins/yams_pdf/manifest.json",
				JSON.stringify({
					name: "yams_pdf",
					version: "0.2.0",
					description: "PDF text extraction",
				}),
			);

			const req = createMockRequest("https://repo.yams.dev/api/v1/plugins");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);

			const body = (await res.json()) as JsonObject;
			expect(body.plugins).toHaveLength(2);
			expect(body.plugins[0].name).toBe("yams_ghidra");
			expect(body.plugins[1].name).toBe("yams_pdf");
		});

		it("should return empty list when no plugins available", async () => {
			const req = createMockRequest("https://repo.yams.dev/api/v1/plugins");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.plugins).toEqual([]);
		});
	});

	describe("GET /api/v1/plugins/:name", () => {
		it("should return plugin metadata", async () => {
			const manifest = {
				name: "yams_ghidra",
				version: "0.1.0",
				description: "Binary analysis via Ghidra",
				author: "YAMS Team",
				license: "Apache-2.0",
				interfaces: ["content_extractor_v1"],
				homepage: "https://github.com/yams/plugins/ghidra",
			};
			getMockBucket(env).set(
				"plugins/yams_ghidra/manifest.json",
				JSON.stringify(manifest),
			);

			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.name).toBe("yams_ghidra");
			expect(body.version).toBe("0.1.0");
			expect(body.description).toBe("Binary analysis via Ghidra");
		});

		it("should return 404 for non-existent plugin", async () => {
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/nonexistent",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
			const body = (await res.json()) as JsonObject;
			expect(body.error).toContain("not found");
		});
	});

	describe("GET /api/v1/plugins/:name/versions", () => {
		it("should list all versions of a plugin", async () => {
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.1.0/manifest.json",
				JSON.stringify({ version: "0.1.0" }),
			);
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.2.0/manifest.json",
				JSON.stringify({ version: "0.2.0" }),
			);
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.3.0/manifest.json",
				JSON.stringify({ version: "0.3.0" }),
			);

			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/versions",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.versions).toEqual(["0.3.0", "0.2.0", "0.1.0"]); // Sorted descending
		});

		it("should return 404 if plugin has no versions", async () => {
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/versions",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
		});
	});

	describe("GET /api/v1/plugins/:name/:version", () => {
		it("should return specific version metadata", async () => {
			const manifest = {
				name: "yams_ghidra",
				version: "0.1.0",
				description: "Binary analysis via Ghidra",
				platform: {
					"linux-x64": {
						url: "https://repo.yams.dev/plugins/yams_ghidra/0.1.0/yams_ghidra-0.1.0-linux-x64.tar.gz",
						checksum: "sha256:abc123",
						size: 2500000,
					},
				},
			};
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.1.0/manifest.json",
				JSON.stringify(manifest),
			);

			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/0.1.0",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.version).toBe("0.1.0");
			expect(body.platform).toHaveProperty("linux-x64");
		});

		it("should return 404 for non-existent version", async () => {
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/99.0.0",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
		});
	});

	describe("GET /api/v1/plugins/:name/latest", () => {
		it("should redirect to latest version download", async () => {
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.1.0/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "0.1.0" }),
			);
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.2.0/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "0.2.0" }),
			);
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.3.0/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "0.3.0" }),
			);

			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.version).toBe("0.3.0"); // Latest version
			expect(body.name).toBe("yams_ghidra");
		});
	});

	describe("POST /api/v1/plugins/:name/install", () => {
		it("should track installation metrics", async () => {
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						version: "0.1.0",
						platform: "linux-x64",
						yams_version: "1.0.0",
					}),
				},
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.success).toBe(true);
		});

		it("should validate request body", async () => {
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ invalid: "data" }),
				},
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(400);
			const body = (await res.json()) as JsonObject;
			expect(body.error).toContain("Invalid");
		});
	});

	describe("CORS headers", () => {
		it("should include CORS headers for API endpoints", async () => {
			const req = createMockRequest("https://repo.yams.dev/api/v1/plugins");
			const res = await worker.fetch(req, env, ctx);

			expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
				"https://repo.yamsmemory.ai",
			);
			expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
		});

		it("should handle OPTIONS preflight requests", async () => {
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra",
				{
					method: "OPTIONS",
				},
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(204);
			expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
				"https://repo.yamsmemory.ai",
			);
			expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
			expect(res.headers.get("Access-Control-Allow-Methods")).toContain("POST");
		});
	});

	describe("Cache headers", () => {
		it("should cache plugin list for short duration", async () => {
			getMockBucket(env).set(
				"plugins/yams_ghidra/manifest.json",
				JSON.stringify({ name: "yams_ghidra" }),
			);

			const req = createMockRequest("https://repo.yams.dev/api/v1/plugins");
			const res = await worker.fetch(req, env, ctx);

			expect(res.headers.get("Cache-Control")).toContain("max-age");
		});

		it("should cache specific version metadata longer than latest", async () => {
			getMockBucket(env).set(
				"plugins/yams_ghidra/0.1.0/manifest.json",
				JSON.stringify({
					name: "yams_ghidra",
					version: "0.1.0",
				}),
			);

			const versionRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/0.1.0",
				),
				env,
				ctx,
			);
			expect(versionRes.headers.get("Cache-Control")).toBe(
				"public, max-age=86400",
			);

			const latestRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(latestRes.status).toBe(200);
			expect(latestRes.headers.get("Cache-Control")).toBe("public, max-age=60");
		});

		it("defaults error responses (400, 404, 413, 502) to Cache-Control: no-store", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins/broken/manifest.json", "{not-json");
			bucket.set("plugins/notobj/0.1.0/manifest.json", "[1, 2, 3]");

			const notFoundRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/missing"),
				env,
				ctx,
			);
			expect(notFoundRes.status).toBe(404);
			expect(notFoundRes.headers.get("Cache-Control")).toBe("no-store");

			const badNameRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/bad$name"),
				env,
				ctx,
			);
			expect(badNameRes.status).toBe(400);
			expect(badNameRes.headers.get("Cache-Control")).toBe("no-store");

			const badManifestRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/broken"),
				env,
				ctx,
			);
			expect(badManifestRes.status).toBe(502);
			expect(badManifestRes.headers.get("Cache-Control")).toBe("no-store");
			expect(badManifestRes.headers.get("X-Content-Type-Options")).toBe(
				"nosniff",
			);
			expect(badManifestRes.headers.get("X-Frame-Options")).toBe("DENY");
			const badManifestText = await badManifestRes.text();
			expect(badManifestText).not.toContain("plugins/broken/manifest.json");
			expect(badManifestText).not.toContain("SyntaxError");
			expect(JSON.parse(badManifestText)).toEqual({
				error: "Invalid plugin manifest",
			});

			const nonObjManifestRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/notobj/0.1.0"),
				env,
				ctx,
			);
			expect(nonObjManifestRes.status).toBe(502);
			expect(nonObjManifestRes.headers.get("Cache-Control")).toBe("no-store");
			const nonObjText = await nonObjManifestRes.text();
			expect(nonObjText).not.toContain("plugins/notobj/0.1.0/manifest.json");
			expect(JSON.parse(nonObjText)).toEqual({
				error: "Invalid plugin manifest",
			});

			const tooLargeRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"Content-Length": "5000",
						},
						body: "x".repeat(5000),
					},
				),
				env,
				ctx,
			);
			expect(tooLargeRes.status).toBe(413);
			expect(tooLargeRes.headers.get("Cache-Control")).toBe("no-store");
			expect(tooLargeRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(tooLargeRes.headers.get("X-Frame-Options")).toBe("DENY");
		});

		it("logs manifestKey and parser detail server-side via console.warn on 502", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins/broken/manifest.json", "{not-json");
			bucket.set("plugins/notobj/0.1.0/manifest.json", "[1, 2, 3]");

			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const res1 = await worker.fetch(
					createMockRequest("https://repo.yams.dev/api/v1/plugins/broken"),
					env,
					ctx,
				);
				expect(res1.status).toBe(502);
				expect(await res1.json()).toEqual({ error: "Invalid plugin manifest" });

				const res2 = await worker.fetch(
					createMockRequest("https://repo.yams.dev/api/v1/plugins/notobj/0.1.0"),
					env,
					ctx,
				);
				expect(res2.status).toBe(502);
				expect(await res2.json()).toEqual({ error: "Invalid plugin manifest" });

				expect(warnSpy).toHaveBeenCalledTimes(2);
				expect(String(warnSpy.mock.calls[0][0])).toContain(
					"plugins/broken/manifest.json",
				);
				expect(String(warnSpy.mock.calls[0][1])).toContain("SyntaxError");
				expect(String(warnSpy.mock.calls[1][0])).toContain(
					"plugins/notobj/0.1.0/manifest.json",
				);
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	describe("Method enforcement and HEAD support", () => {
		it("returns 405 with Allow: POST for non-POST methods on /install", async () => {
			for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
				const req = createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
					{ method },
				);
				const res = await worker.fetch(req, env, ctx);

				expect(res.status, method).toBe(405);
				expect(res.headers.get("Allow"), method).toBe("POST");
				if (method === "HEAD") {
					expect(await res.text()).toBe("");
				}
			}

			// Preserve OPTIONS CORS preflight on /install
			const optionsRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
					{ method: "OPTIONS" },
				),
				env,
				ctx,
			);
			expect(optionsRes.status).toBe(204);
			expect(optionsRes.headers.get("Access-Control-Allow-Origin")).toBe(
				"https://repo.yamsmemory.ai",
			);
		});

		it("returns 405 with Allow: GET, HEAD for mutating methods on read routes", async () => {
			const paths = [
				"/api/v1/plugins",
				"/api/v1/plugins/yams_ghidra",
				"/api/v1/plugins/yams_ghidra/versions",
				"/api/v1/plugins/yams_ghidra/latest",
				"/api/v1/plugins/yams_ghidra/0.1.0",
			];

			for (const path of paths) {
				const res = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`, { method: "POST" }),
					env,
					ctx,
				);
				expect(res.status, path).toBe(405);
				expect(res.headers.get("Allow"), path).toBe("GET, HEAD");
			}
		});

		it("supports HEAD on plugin read endpoints with empty body", async () => {
			getMockBucket(env).set(
				"plugins/yams_ghidra/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "0.1.0" }),
			);

			const res = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/yams_ghidra", {
					method: "HEAD",
				}),
				env,
				ctx,
			);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);
			expect(await res.text()).toBe("");
		});
	});

	describe("Route boundary and slug validation", () => {
		it("rejects prefix-confused /api/v1/pluginsfoo and extra path segments with 404", async () => {
			const bucket = getMockBucket(env);
			bucket.set(
				"plugins/foo/0.1.0/manifest.json",
				JSON.stringify({ name: "foo", version: "0.1.0" }),
			);
			const getSpy = vi.spyOn(bucket, "get");
			const listSpy = vi.spyOn(bucket, "list");

			const paths = [
				"/api/v1/pluginsfoo",
				"/api/v1/plugins/foo/latest/extra",
				"/api/v1/plugins/foo/versions/extra",
				"/api/v1/plugins/foo/install/extra",
				"/api/v1/plugins/foo/0.1.0/extra",
			];

			for (const path of paths) {
				const res = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`),
					env,
					ctx,
				);
				expect(res.status, path).toBe(404);
			}

			expect(getSpy).not.toHaveBeenCalled();
			expect(listSpy).not.toHaveBeenCalled();
		});

		it("rejects traversal and invalid plugin names or versions without touching R2", async () => {
			const bucket = getMockBucket(env);
			bucket.set(
				"plugins/bar/manifest.json",
				JSON.stringify({ name: "bar", version: "0.1.0" }),
			);
			const getSpy = vi.spyOn(bucket, "get");
			const listSpy = vi.spyOn(bucket, "list");

			const traversalPaths = [
				"/api/v1/plugins/foo/../bar",
				"/api/v1/plugins/%2e%2e",
				"/api/v1/plugins/%2e%2e/versions",
			];
			for (const path of traversalPaths) {
				const res = await worker.fetch(createRawApiRequest(path), env, ctx);
				expect(res.status, path).toBe(404);
			}

			const invalidSlugs = [
				"/api/v1/plugins/bad$name",
				"/api/v1/plugins/foo..bar",
				"/api/v1/plugins/yams_ghidra/bad$ver",
				"/api/v1/plugins/yams_ghidra/1.0..0",
				"/api/v1/plugins/yams_ghidra/",
			];
			for (const path of invalidSlugs) {
				const res = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`),
					env,
					ctx,
				);
				expect(res.status, path).toBe(400);
			}

			expect(getSpy).not.toHaveBeenCalled();
			expect(listSpy).not.toHaveBeenCalled();
		});
	});

	describe("POST /api/v1/plugins/:name/install hardening", () => {
		it("rejects oversized Content-Length (> 4096 bytes) with 413", async () => {
			const oversizedBody = JSON.stringify({
				version: "0.1.0",
				platform: "linux-x64",
				yams_version: "1.0.0",
				padding: "x".repeat(4200),
			});
			const req = createMockRequest(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"Content-Length": String(oversizedBody.length),
					},
					body: oversizedBody,
				},
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(413);
		});

		it("rejects streamed body > 4096 bytes without Content-Length with 413", async () => {
			let chunksEnqueued = 0;
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					chunksEnqueued++;
					controller.enqueue(new Uint8Array(1024).fill(97)); // 'a'
					if (chunksEnqueued >= 20) {
						controller.close();
					}
				},
				cancel() {
					cancelled = true;
				},
			});

			const req = new Request(
				"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: stream,
					duplex: "half",
				} as RequestInit,
			);
			expect(req.headers.get("Content-Length")).toBeNull();

			const res = await worker.fetch(req, env, ctx);
			expect(res.status).toBe(413);
			expect(cancelled).toBe(true);
			expect(chunksEnqueued).toBeLessThan(20);
		});

		it("rejects non-string, empty, or overly long install fields with 400", async () => {
			const invalidPayloads: unknown[] = [
				null,
				[],
				{ version: 123, platform: "linux-x64", yams_version: "1.0.0" },
				{ version: "0.1.0", platform: ["linux-x64"], yams_version: "1.0.0" },
				{ version: "0.1.0", platform: "linux-x64", yams_version: { v: "1" } },
				{ version: "   ", platform: "linux-x64", yams_version: "1.0.0" },
				{
					version: "a".repeat(129),
					platform: "linux-x64",
					yams_version: "1.0.0",
				},
			];

			for (const payload of invalidPayloads) {
				const req = createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/install",
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(payload),
					},
				);
				const res = await worker.fetch(req, env, ctx);
				expect(res.status, JSON.stringify(payload)).toBe(400);
			}
		});
	});

	describe("SemVer 2.0.0 sorting and non-version directory filtering", () => {
		it("sorts versions according to SemVer 2.0.0 section 11 precedence", async () => {
			const bucket = getMockBucket(env);
			const inputVersions = [
				"1.0.0-alpha",
				"1.0.0-beta.2",
				"1.0.0-rc.1",
				"1.0.0",
				"1.0.0-alpha.beta",
				"1.0.0-beta.11",
				"1.0.0-alpha.1",
				"1.0.0-beta",
				"2.0.0",
				"10.0.0",
				"1.0.0-10",
				"1.0.0-2",
				"1.0.0-A",
				"1.0.0-alpha.1.0",
			];
			for (const version of inputVersions) {
				bucket.set(
					`plugins/yams_ghidra/${version}/manifest.json`,
					JSON.stringify({ name: "yams_ghidra", version }),
				);
			}

			const versionsRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/versions",
				),
				env,
				ctx,
			);
			expect(versionsRes.status).toBe(200);
			const body = (await versionsRes.json()) as JsonObject;
			expect(body.versions).toEqual([
				"10.0.0",
				"2.0.0",
				"1.0.0",
				"1.0.0-rc.1",
				"1.0.0-beta.11",
				"1.0.0-beta.2",
				"1.0.0-beta",
				"1.0.0-alpha.beta",
				"1.0.0-alpha.1.0",
				"1.0.0-alpha.1",
				"1.0.0-alpha",
				"1.0.0-A",
				"1.0.0-10",
				"1.0.0-2",
			]);

			const latestRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(latestRes.status).toBe(200);
			expect(latestRes.headers.get("Cache-Control")).toBe("public, max-age=60");
			const latestBody = (await latestRes.json()) as JsonObject;
			expect(latestBody.version).toBe("10.0.0");
		});

		it("ranks stable release higher than prerelease in /latest", async () => {
			const bucket = getMockBucket(env);
			bucket.set(
				"plugins/yams_ghidra/1.0.0-rc.1/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "1.0.0-rc.1" }),
			);
			bucket.set(
				"plugins/yams_ghidra/1.0.0/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "1.0.0" }),
			);

			const res = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.version).toBe("1.0.0");
		});

		it("ignores non-SemVer subdirectories in /versions and /latest", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins/yams_ghidra/assets/icon.png", "png");
			bucket.set("plugins/yams_ghidra/docs/README.md", "readme");
			bucket.set("plugins/yams_ghidra/v9.9.9/manifest.json", "{}");
			bucket.set("plugins/yams_ghidra/01.0.0/manifest.json", "{}");
			bucket.set("plugins/yams_ghidra/1.0/manifest.json", "{}");
			bucket.set("plugins/yams_ghidra/1.0.0-01/manifest.json", "{}");
			bucket.set(
				"plugins/yams_ghidra/0.2.0/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "0.2.0" }),
			);

			const versionsRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/versions",
				),
				env,
				ctx,
			);
			expect(versionsRes.status).toBe(200);
			const versionsBody = (await versionsRes.json()) as JsonObject;
			expect(versionsBody.versions).toEqual(["0.2.0"]);

			const latestRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(latestRes.status).toBe(200);
			const latestBody = (await latestRes.json()) as JsonObject;
			expect(latestBody.version).toBe("0.2.0");
		});

		it("returns 404 when only non-SemVer subdirectories exist", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins/yams_ghidra/assets/icon.png", "png");

			const versionsRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/versions",
				),
				env,
				ctx,
			);
			expect(versionsRes.status).toBe(404);

			const latestRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(latestRes.status).toBe(404);
		});

		it("skips incomplete version folders missing manifest.json in /latest", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins/yams_ghidra/0.4.0/plugin.tar.gz", "incomplete");
			bucket.set("plugins/yams_ghidra/0.3.0/notes.txt", "incomplete");
			bucket.set(
				"plugins/yams_ghidra/0.2.0/manifest.json",
				JSON.stringify({ name: "yams_ghidra", version: "0.2.0" }),
			);

			const res = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(res.status).toBe(200);
			expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
			const body = (await res.json()) as JsonObject;
			expect(body.version).toBe("0.2.0");
		});

		it("returns 404 in /latest when all version folders are missing manifest.json", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins/yams_ghidra/0.2.0/plugin.tar.gz", "incomplete");
			bucket.set("plugins/yams_ghidra/0.1.0/plugin.tar.gz", "incomplete");

			const res = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins/yams_ghidra/latest",
				),
				env,
				ctx,
			);
			expect(res.status).toBe(404);
			expect(res.headers.get("Cache-Control")).toBe("no-store");
		});
	});

	describe("Plugin catalog batching, fault tolerance, caching, and pagination", () => {
		it("fetches manifests with bounded concurrency (batch size <= 6)", async () => {
			const bucket = getMockBucket(env);
			for (let i = 1; i <= 15; i++) {
				const name = `plugin_${String(i).padStart(2, "0")}`;
				bucket.set(
					`plugins/${name}/manifest.json`,
					JSON.stringify({
						name,
						version: "1.0.0",
						description: `Plugin ${i}`,
						downloads: i,
					}),
				);
			}

			let inFlight = 0;
			let maxInFlight = 0;
			const origGet = bucket.get.bind(bucket);
			vi.spyOn(bucket, "get").mockImplementation(async (key: string) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 5));
				try {
					return await origGet(key);
				} finally {
					inFlight--;
				}
			});

			const res = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins"),
				env,
				ctx,
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.plugins).toHaveLength(15);
			expect(maxInFlight).toBeGreaterThan(1);
			expect(maxInFlight).toBeLessThanOrEqual(6);
		});

		it("skips and logs missing or malformed manifests instead of returning 502", async () => {
			const bucket = getMockBucket(env);
			bucket.set(
				"plugins/good_a/manifest.json",
				JSON.stringify({
					name: "good_a",
					version: "1.0.0",
					description: "Valid plugin A",
				}),
			);
			bucket.set("plugins/bad_json/manifest.json", "{broken json");
			bucket.set("plugins/non_object/manifest.json", JSON.stringify(["array"]));
			bucket.set("plugins/missing_manifest/0.1.0/plugin.tar.gz", "tarball");
			bucket.set(
				"plugins/good_b/manifest.json",
				JSON.stringify({
					name: "good_b",
					version: "2.0.0",
					description: "Valid plugin B",
					downloads: 42,
				}),
			);

			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const res = await worker.fetch(
					createMockRequest("https://repo.yams.dev/api/v1/plugins"),
					env,
					ctx,
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as JsonObject;
				expect(body.plugins).toEqual([
					{
						name: "good_a",
						version: "1.0.0",
						description: "Valid plugin A",
						downloads: 0,
					},
					{
						name: "good_b",
						version: "2.0.0",
						description: "Valid plugin B",
						downloads: 42,
					},
				]);
				expect(warnSpy).toHaveBeenCalledTimes(3);
			} finally {
				warnSpy.mockRestore();
			}
		});

		it("caches assembled 200 catalog JSON with clean synthetic GET cache key", async () => {
			const bucket = getMockBucket(env);
			bucket.set(
				"plugins/yams_ghidra/manifest.json",
				JSON.stringify({
					name: "yams_ghidra",
					version: "0.1.0",
					description: "Ghidra plugin",
				}),
			);
			const cache = new MockCache();
			(env as Env & { REPOSITORY_CACHE: Cache }).REPOSITORY_CACHE =
				cache as unknown as Cache;

			const listSpy = vi.spyOn(bucket, "list");
			const getSpy = vi.spyOn(bucket, "get");

			// Cold GET with noisy query string populates cache under clean synthetic key
			const first = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/api/v1/plugins?cachebust=12345",
				),
				env,
				ctx,
			);
			await ctx.flush();

			expect(first.status).toBe(200);
			expect(first.headers.get("Cache-Control")).toBe("public, max-age=60");
			expect((await first.json() as JsonObject).plugins).toHaveLength(1);
			expect(listSpy).toHaveBeenCalledTimes(1);
			expect(getSpy).toHaveBeenCalledTimes(1);
			expect(cache.storedKeys).toEqual([
				"https://repo.yams.dev/__yams_plugin_cache/v1/plugins",
			]);
			expect(cache.matchedMethods).toEqual(["GET"]);

			// Subsequent GET with different query string hits cache without calling R2
			const second = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins?other=999"),
				env,
				ctx,
			);
			expect(second.status).toBe(200);
			expect((await second.json() as JsonObject).plugins).toHaveLength(1);
			expect(listSpy).toHaveBeenCalledTimes(1);
			expect(getSpy).toHaveBeenCalledTimes(1);

			// Subsequent HEAD also hits the same GET cache key and returns empty body
			const headRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins", {
					method: "HEAD",
				}),
				env,
				ctx,
			);
			expect(headRes.status).toBe(200);
			expect(await headRes.text()).toBe("");
			expect(listSpy).toHaveBeenCalledTimes(1);
			expect(getSpy).toHaveBeenCalledTimes(1);
			expect(cache.matchedMethods).toEqual(["GET", "GET", "GET"]);
		});

		it("paginates across multiple R2 pages for plugin list, versions, and latest", async () => {
			const bucket = getMockBucket(env);
			bucket.setPageLimit(2);

			// 5 plugins -> 3 R2 list pages
			for (let i = 1; i <= 5; i++) {
				const name = `plug_${i}`;
				bucket.set(
					`plugins/${name}/manifest.json`,
					JSON.stringify({ name, version: "1.0.0", description: `P${i}` }),
				);
			}
			// 5 versions for plug_1 -> 3 R2 list pages
			for (let v = 1; v <= 5; v++) {
				bucket.set(
					`plugins/plug_1/0.${v}.0/manifest.json`,
					JSON.stringify({ name: "plug_1", version: `0.${v}.0` }),
				);
			}

			const listRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins"),
				env,
				ctx,
			);
			expect(listRes.status).toBe(200);
			expect(((await listRes.json()) as JsonObject).plugins).toHaveLength(5);

			const versionsRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/plug_1/versions"),
				env,
				ctx,
			);
			expect(versionsRes.status).toBe(200);
			expect(((await versionsRes.json()) as JsonObject).versions).toEqual([
				"0.5.0",
				"0.4.0",
				"0.3.0",
				"0.2.0",
				"0.1.0",
			]);

			const latestRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/plug_1/latest"),
				env,
				ctx,
			);
			expect(latestRes.status).toBe(200);
			expect(((await latestRes.json()) as JsonObject).version).toBe("0.5.0");
		});

		it("bounds R2 pagination to 10 pages maximum", async () => {
			const bucket = getMockBucket(env);
			bucket.setPageLimit(2);
			// 25 versions -> would need 13 pages, should stop after 10 pages (20 entries)
			for (let v = 1; v <= 25; v++) {
				bucket.set(
					`plugins/many/0.${v}.0/manifest.json`,
					JSON.stringify({ name: "many", version: `0.${v}.0` }),
				);
			}

			const listSpy = vi.spyOn(bucket, "list");
			const res = await worker.fetch(
				createMockRequest("https://repo.yams.dev/api/v1/plugins/many/versions"),
				env,
				ctx,
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(listSpy).toHaveBeenCalledTimes(10);
			expect(body.versions).toHaveLength(20);
		});

		it("skips cache.put when an R2 get() throws a transient error during catalog batching", async () => {
			const bucket = getMockBucket(env);
			bucket.set(
				"plugins/good_a/manifest.json",
				JSON.stringify({
					name: "good_a",
					version: "1.0.0",
					description: "Valid plugin",
				}),
			);
			bucket.set(
				"plugins/flaky_b/manifest.json",
				JSON.stringify({
					name: "flaky_b",
					version: "1.0.0",
					description: "Transient failure plugin",
				}),
			);

			const cache = new MockCache();
			(env as Env & { REPOSITORY_CACHE: Cache }).REPOSITORY_CACHE =
				cache as unknown as Cache;

			const origGet = bucket.get.bind(bucket);
			vi.spyOn(bucket, "get").mockImplementation(async (key: string) => {
				if (key === "plugins/flaky_b/manifest.json") {
					throw new Error("Transient R2 network timeout");
				}
				return origGet(key);
			});

			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const res = await worker.fetch(
					createMockRequest("https://repo.yams.dev/api/v1/plugins"),
					env,
					ctx,
				);
				await ctx.flush();

				expect(res.status).toBe(200);
				expect(res.headers.get("Cache-Control")).toBe("no-store");
				const body = (await res.json()) as JsonObject;
				expect(body.plugins).toHaveLength(1);
				expect(body.plugins[0].name).toBe("good_a");
				expect(cache.storedKeys).toEqual([]);
				expect(warnSpy).toHaveBeenCalledTimes(1);
			} finally {
				warnSpy.mockRestore();
			}
		});
	});
});
