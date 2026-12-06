import { describe, it, expect, beforeEach, vi } from "vitest";
import worker from "../src/worker";
import {
	createMockEnv,
	createMockRequest,
	MockExecutionContext,
	getMockBucket,
} from "./mocks";
import type { Env } from "../src/worker";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObject = any;

function createRawPathRequest(path: string): Request {
	const request = createMockRequest("https://repo.yams.dev/");
	Object.defineProperty(request, "url", {
		value: `https://repo.yams.dev${path}`,
	});
	return request;
}

class RecordingCache {
	readonly matchedKeys: string[] = [];
	readonly storedKeys: string[] = [];
	private readonly entries = new Map<string, Response>();

	private key(request: RequestInfo | URL): string {
		return request instanceof Request ? request.url : String(request);
	}

	async match(request: RequestInfo | URL): Promise<Response | undefined> {
		const key = this.key(request);
		this.matchedKeys.push(key);
		return this.entries.get(key)?.clone();
	}

	async put(request: RequestInfo | URL, response: Response): Promise<void> {
		const key = this.key(request);
		this.storedKeys.push(key);
		this.entries.set(key, response.clone());
	}
}

describe("YAMS Repository Worker", () => {
	let env: Env;
	let ctx: MockExecutionContext;

	beforeEach(() => {
		env = createMockEnv();
		ctx = new MockExecutionContext();
	});

	describe("Root endpoint", () => {
		it("should return service info with endpoints", async () => {
			const req = createMockRequest("https://repo.yams.dev/");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);

			const body = (await res.json()) as JsonObject;
			expect(body).toEqual({
				service: "yams-repo",
				endpoints: {
					apt: "/aptrepo",
					yum: "/yumrepo",
					arch: "/archrepo",
					manifest: "/latest.json",
					gpg_key: "/gpg.key",
				},
			});
		});

		it("should handle empty path", async () => {
			const req = createMockRequest("https://repo.yams.dev");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.service).toBe("yams-repo");
		});
	});

	describe("Latest manifest endpoint", () => {
		it("should serve latest.json", async () => {
			const manifest = { version: "1.0.0", packages: [] };
			getMockBucket(env).set("latest.json", JSON.stringify(manifest));

			const req = createMockRequest("https://repo.yams.dev/latest.json");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);
			const body = (await res.json()) as JsonObject;
			expect(body).toEqual(manifest);
		});

		it("should return 404 if manifest not found", async () => {
			const req = createMockRequest("https://repo.yams.dev/latest.json");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
			const body = (await res.json()) as JsonObject;
			expect(body.error).toBe("object not found");
		});

		it("should include security headers", async () => {
			getMockBucket(env).set("latest.json", "{}");
			const req = createMockRequest("https://repo.yams.dev/latest.json");
			const res = await worker.fetch(req, env, ctx);

			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(res.headers.get("X-Frame-Options")).toBe("DENY");
			expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
		});
	});

	describe("GPG key endpoint", () => {
		it("should serve gpg.key", async () => {
			const gpgKey =
				"-----BEGIN PGP PUBLIC KEY BLOCK-----\ntest\n-----END PGP PUBLIC KEY BLOCK-----";
			getMockBucket(env).set("gpg.key", gpgKey);

			const req = createMockRequest("https://repo.yams.dev/gpg.key");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("application/pgp-keys");
			const body = await res.text();
			expect(body).toBe(gpgKey);
		});

		it("should return 404 if key not found", async () => {
			const req = createMockRequest("https://repo.yams.dev/gpg.key");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
		});
	});

	describe("non-repository object caching", () => {
		it("preserves short caching for plugin downloads", async () => {
			getMockBucket(env).set("plugins/example/1.0.0/plugin.tar.gz", "plugin");

			const req = createMockRequest(
				"https://repo.yams.dev/plugins/example/1.0.0/plugin.tar.gz",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
		});
	});

	describe("APT repository endpoint", () => {
		it("should serve Release file", async () => {
			const release = "Origin: YAMS\nLabel: YAMS\nSuite: stable";
			getMockBucket(env).set("aptrepo/dists/stable/Release", release);

			const req = createMockRequest(
				"https://repo.yams.dev/aptrepo/dists/stable/Release",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
			const body = await res.text();
			expect(body).toBe(release);
		});

		it("should serve Packages file", async () => {
			const packages = "Package: yams\nVersion: 1.0.0";
			getMockBucket(env).set(
				"aptrepo/dists/stable/main/binary-amd64/Packages",
				packages,
			);

			const req = createMockRequest(
				"https://repo.yams.dev/aptrepo/dists/stable/main/binary-amd64/Packages",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
		});

		it("should serve .deb packages with immutable cache", async () => {
			const debContent = new ArrayBuffer(1024);
			getMockBucket(env).set(
				"aptrepo/pool/main/y/yams/yams_1.0.0_amd64.deb",
				debContent,
			);

			const req = createMockRequest(
				"https://repo.yams.dev/aptrepo/pool/main/y/yams/yams_1.0.0_amd64.deb",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/vnd.debian.binary-package",
			);
			expect(res.headers.get("Cache-Control")).toBe(
				"public, max-age=31536000, immutable",
			);
		});

		it("should require metadata revalidation", async () => {
			getMockBucket(env).set("aptrepo/dists/stable/Release", "test");

			const req = createMockRequest(
				"https://repo.yams.dev/aptrepo/dists/stable/Release",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Cache-Control")).toBe(
				"public, max-age=0, must-revalidate",
			);
		});
	});

	describe("YUM repository endpoint", () => {
		it("should serve repomd.xml", async () => {
			const repomd = '<?xml version="1.0"?><repomd></repomd>';
			getMockBucket(env).set("yumrepo/repodata/repomd.xml", repomd);

			const req = createMockRequest(
				"https://repo.yams.dev/yumrepo/repodata/repomd.xml",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/xml; charset=utf-8",
			);
		});

		it("should serve .rpm packages with immutable cache", async () => {
			const rpmContent = new ArrayBuffer(2048);
			getMockBucket(env).set("yumrepo/yams-1.0.0-1.x86_64.rpm", rpmContent);

			const req = createMockRequest(
				"https://repo.yams.dev/yumrepo/yams-1.0.0-1.x86_64.rpm",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("application/x-rpm");
			expect(res.headers.get("Cache-Control")).toBe(
				"public, max-age=31536000, immutable",
			);
		});
	});

	describe("ETag support", () => {
		it("should return 304 for matching ETag", async () => {
			const etag = '"test-etag-123"';
			getMockBucket(env).set("latest.json", "{}", etag);

			const req = createMockRequest("https://repo.yams.dev/latest.json", {
				headers: { "If-None-Match": etag },
			});
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(304);
			expect(res.headers.get("ETag")).toBe(etag);
		});

		it("should return full content for non-matching ETag", async () => {
			const etag = '"test-etag-123"';
			getMockBucket(env).set("latest.json", '{"version":"1.0.0"}', etag);

			const req = createMockRequest("https://repo.yams.dev/latest.json", {
				headers: { "If-None-Match": '"different-etag"' },
			});
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(200);
			const body = (await res.json()) as JsonObject;
			expect(body.version).toBe("1.0.0");
		});
	});

	describe("Error handling", () => {
		it("should return 404 for unknown routes", async () => {
			const req = createMockRequest("https://repo.yams.dev/unknown/path");
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
			const body = (await res.json()) as JsonObject;
			expect(body.error).toBe("unknown route");
		});

		it("should include CF-Ray in error responses", async () => {
			const req = createMockRequest("https://repo.yams.dev/unknown", {
				headers: { "CF-Ray": "test-ray-id" },
			});
			const res = await worker.fetch(req, env, ctx);

			expect(res.status).toBe(404);
			const body = (await res.json()) as JsonObject;
			expect(body.cfRay).toBe("test-ray-id");
		});
	});

	describe("Content-Type detection", () => {
		it("should detect .json files", async () => {
			getMockBucket(env).set("test.json", "{}");
			const req = createMockRequest("https://repo.yams.dev/aptrepo/test.json");
			const res = await worker.fetch(req, env, ctx);

			expect(res.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);
		});

		it("should detect .gz files", async () => {
			getMockBucket(env).set("aptrepo/Packages.gz", new ArrayBuffer(512));
			const req = createMockRequest(
				"https://repo.yams.dev/aptrepo/Packages.gz",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.headers.get("Content-Type")).toBe("application/gzip");
		});

		it("should detect .xz files", async () => {
			getMockBucket(env).set(
				"yumrepo/repodata/primary.xml.xz",
				new ArrayBuffer(512),
			);
			const req = createMockRequest(
				"https://repo.yams.dev/yumrepo/repodata/primary.xml.xz",
			);
			const res = await worker.fetch(req, env, ctx);

			expect(res.headers.get("Content-Type")).toBe("application/x-xz");
		});
	});

	describe("Experimental repository isolation", () => {
		it("maps each exact experimental route into its channel prefix", async () => {
			const bucket = getMockBucket(env);
			bucket.set("experimental/aptrepo/dists/experimental/Release", "apt");
			bucket.set("experimental/yumrepo/repodata/repomd.xml", "yum");
			bucket.set("experimental/archrepo/os/x86_64/yams.db", "arch");
			bucket.set("experimental/latest.json", '{"channel":"nightly"}');

			const cases = [
				["/experimental/aptrepo/dists/experimental/Release", "apt"],
				["/experimental/yumrepo/repodata/repomd.xml", "yum"],
				["/experimental/archrepo/os/x86_64/yams.db", "arch"],
				["/experimental/latest.json", '{"channel":"nightly"}'],
			] as const;
			for (const [path, expected] of cases) {
				const response = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`),
					env,
					ctx,
				);
				expect(response.status, path).toBe(200);
				expect(await response.text(), path).toBe(expected);
			}
		});

		it("rejects prefix-confused repository routes", async () => {
			const paths = [
				"/aptrepository/file.deb",
				"/yumrepository/file.rpm",
				"/archrepository/file.pkg.tar.zst",
				"/experimental/aptrepository/file.deb",
				"/experimental/yumrepository/file.rpm",
				"/experimental/archrepository/file.pkg.tar.zst",
				"/experimental-other/aptrepo/file.deb",
				"/experimental/latest.json/extra",
			];
			for (const path of paths) {
				const response = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`),
					env,
					ctx,
				);
				expect(response.status, path).toBe(404);
			}
		});

		it("rejects raw and percent-encoded traversal or separators", async () => {
			getMockBucket(env).set("latest.json", "stable-secret");
			getMockBucket(env).set("experimental/latest.json", "experimental-secret");
			const paths = [
				"/aptrepo/../latest.json",
				"/experimental/aptrepo/../../latest.json",
				"/experimental/aptrepo/%2e%2e/latest.json",
				"/experimental/aptrepo/%2Flatest.json",
				"/experimental/%61ptrepo/file.deb",
				"/aptrepo/file%2Edeb",
			];
			for (const path of paths) {
				const response = await worker.fetch(createRawPathRequest(path), env, ctx);
				expect(response.status, path).toBe(404);
				expect(await response.text(), path).not.toContain("secret");
			}
		});

		it("keeps immutable cache keys and payloads channel-specific", async () => {
			const bucket = getMockBucket(env);
			bucket.set("aptrepo/pool/yams.deb", "stable", '"stable-etag"');
			bucket.set(
				"experimental/aptrepo/pool/yams.deb",
				"experimental",
				'"experimental-etag"',
			);
			const cache = new RecordingCache();
			(env as Env & { REPOSITORY_CACHE: Cache }).REPOSITORY_CACHE =
				cache as unknown as Cache;

			const stable = await worker.fetch(
				createMockRequest("https://repo.yams.dev/aptrepo/pool/yams.deb"),
				env,
				ctx,
			);
			const experimental = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/experimental/aptrepo/pool/yams.deb",
				),
				env,
				ctx,
			);

			expect(await stable.text()).toBe("stable");
			expect(await experimental.text()).toBe("experimental");
			expect(cache.matchedKeys).toHaveLength(2);
			expect(new Set(cache.matchedKeys).size).toBe(2);
			expect(cache.matchedKeys[0]).toContain("/stable/");
			expect(cache.matchedKeys[1]).toContain("/experimental/");
		});

		it("never stores mutable metadata in the immutable cache", async () => {
			const bucket = getMockBucket(env);
			bucket.set("aptrepo/dists/stable/Release", "stable metadata");
			bucket.set(
				"experimental/aptrepo/dists/experimental/Release",
				"experimental metadata",
			);
			const cache = new RecordingCache();
			(env as Env & { REPOSITORY_CACHE: Cache }).REPOSITORY_CACHE =
				cache as unknown as Cache;

			for (const path of [
				"/aptrepo/dists/stable/Release",
				"/experimental/aptrepo/dists/experimental/Release",
			]) {
				const response = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`),
					env,
					ctx,
				);
				expect(response.status).toBe(200);
				expect(response.headers.get("Cache-Control")).toBe(
					"public, max-age=0, must-revalidate",
				);
			}
			expect(cache.matchedKeys).toEqual([]);
			expect(cache.storedKeys).toEqual([]);
		});
	});

	describe("HTTP method enforcement and HEAD optimization", () => {
		it("returns 405 with Allow: GET, HEAD for disallowed methods on non-API routes", async () => {
			const bucket = getMockBucket(env);
			bucket.set("latest.json", '{"version":"1.0.0"}');
			bucket.set("gpg.key", "key");
			bucket.set("aptrepo/dists/stable/Release", "release");
			bucket.set("experimental/aptrepo/dists/experimental/Release", "exp");
			bucket.set("plugins/yams_ghidra/0.1.0/plugin.tar.gz", "plugin");

			const getSpy = vi.spyOn(bucket, "get");
			const headSpy = vi.spyOn(bucket, "head");
			const listSpy = vi.spyOn(bucket, "list");

			const cases = [
				["POST", "/"],
				["PUT", "/latest.json"],
				["DELETE", "/gpg.key"],
				["POST", "/aptrepo/dists/stable/Release"],
				["PATCH", "/experimental/aptrepo/dists/experimental/Release"],
				["DELETE", "/plugins/yams_ghidra/0.1.0/plugin.tar.gz"],
			] as const;

			for (const [method, path] of cases) {
				const res = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`, { method }),
					env,
					ctx,
				);
				expect(res.status, `${method} ${path}`).toBe(405);
				expect(res.headers.get("Allow"), `${method} ${path}`).toBe("GET, HEAD");
			}

			expect(getSpy).not.toHaveBeenCalled();
			expect(headSpy).not.toHaveBeenCalled();
			expect(listSpy).not.toHaveBeenCalled();
		});

		it("supports HEAD on root with empty body and Content-Type header", async () => {
			const res = await worker.fetch(
				createMockRequest("https://repo.yams.dev/", { method: "HEAD" }),
				env,
				ctx,
			);

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);
			expect(await res.text()).toBe("");
		});

		it("uses REPO_BUCKET.head() instead of get() for HEAD requests and preserves headers", async () => {
			const bucket = getMockBucket(env);
			const payload = '{"version":"1.2.3"}';
			bucket.set("latest.json", payload, '"etag-latest"');
			bucket.set("gpg.key", "PUBLIC-KEY", '"etag-gpg"');
			bucket.set("plugins/example/1.0.0/plugin.tar.gz", "tarball", '"etag-plg"');

			const getSpy = vi.spyOn(bucket, "get");
			const headSpy = vi.spyOn(bucket, "head");

			const latestRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/latest.json", {
					method: "HEAD",
				}),
				env,
				ctx,
			);
			expect(latestRes.status).toBe(200);
			expect(latestRes.headers.get("ETag")).toBe('"etag-latest"');
			expect(latestRes.headers.get("Content-Length")).toBe(
				String(payload.length),
			);
			expect(latestRes.headers.get("Content-Type")).toBe(
				"application/json; charset=utf-8",
			);
			expect(await latestRes.text()).toBe("");

			const gpgRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/gpg.key", { method: "HEAD" }),
				env,
				ctx,
			);
			expect(gpgRes.status).toBe(200);
			expect(gpgRes.headers.get("Content-Type")).toBe("application/pgp-keys");
			expect(gpgRes.headers.get("ETag")).toBe('"etag-gpg"');
			expect(await gpgRes.text()).toBe("");

			const notModifiedRes = await worker.fetch(
				createMockRequest(
					"https://repo.yams.dev/plugins/example/1.0.0/plugin.tar.gz",
					{
						method: "HEAD",
						headers: { "If-None-Match": '"etag-plg"' },
					},
				),
				env,
				ctx,
			);
			expect(notModifiedRes.status).toBe(304);
			expect(notModifiedRes.headers.get("ETag")).toBe('"etag-plg"');
			expect(await notModifiedRes.text()).toBe("");

			expect(headSpy).toHaveBeenCalledTimes(3);
			expect(getSpy).not.toHaveBeenCalled();
		});

		it("checks immutable Cache API for HEAD hits and uses head() on cache misses", async () => {
			const bucket = getMockBucket(env);
			bucket.set("aptrepo/pool/yams.deb", "deb-binary", '"deb-etag"');
			const cache = new RecordingCache();
			(env as Env & { REPOSITORY_CACHE: Cache }).REPOSITORY_CACHE =
				cache as unknown as Cache;

			const getSpy = vi.spyOn(bucket, "get");
			const headSpy = vi.spyOn(bucket, "head");

			// Cold HEAD misses cache, calls head(), does not populate cache
			const coldHead = await worker.fetch(
				createMockRequest("https://repo.yams.dev/aptrepo/pool/yams.deb", {
					method: "HEAD",
				}),
				env,
				ctx,
			);
			expect(coldHead.status).toBe(200);
			expect(coldHead.headers.get("ETag")).toBe('"deb-etag"');
			expect(coldHead.headers.get("Content-Length")).toBe("10");
			expect(await coldHead.text()).toBe("");
			expect(headSpy).toHaveBeenCalledTimes(1);
			expect(getSpy).not.toHaveBeenCalled();
			expect(cache.matchedKeys).toHaveLength(1);
			expect(cache.storedKeys).toHaveLength(0);

			// GET warms the immutable cache
			const warmGet = await worker.fetch(
				createMockRequest("https://repo.yams.dev/aptrepo/pool/yams.deb"),
				env,
				ctx,
			);
			expect(warmGet.status).toBe(200);
			expect(await warmGet.text()).toBe("deb-binary");
			expect(getSpy).toHaveBeenCalledTimes(1);
			expect(cache.storedKeys).toHaveLength(1);

			// Subsequent HEAD hits cache without calling R2 head() or get()
			const cachedHead = await worker.fetch(
				createMockRequest("https://repo.yams.dev/aptrepo/pool/yams.deb", {
					method: "HEAD",
				}),
				env,
				ctx,
			);
			expect(cachedHead.status).toBe(200);
			expect(cachedHead.headers.get("ETag")).toBe('"deb-etag"');
			expect(cachedHead.headers.get("Cache-Control")).toBe(
				"public, max-age=31536000, immutable",
			);
			expect(await cachedHead.text()).toBe("");
			expect(headSpy).toHaveBeenCalledTimes(1);
			expect(getSpy).toHaveBeenCalledTimes(1);
		});
	});

	describe("R2 list amplification protection on file-like 404s", () => {
		it("skips REPO_BUCKET.list() when missing path has a file extension", async () => {
			const bucket = getMockBucket(env);
			const listSpy = vi.spyOn(bucket, "list");

			const missingFiles = [
				"/aptrepo/pool/main/y/yams/missing.deb",
				"/yumrepo/missing-1.0.0.rpm",
				"/yumrepo/repodata/missing.xml",
				"/aptrepo/dists/stable/Packages.gz",
				"/latest.json",
				"/gpg.key",
				"/archrepo/missing.pkg.tar.zst",
				"/archrepo/yams.db.sig",
				"/aptrepo/dists/stable/Release.asc",
			];

			for (const path of missingFiles) {
				const res = await worker.fetch(
					createMockRequest(`https://repo.yams.dev${path}`),
					env,
					ctx,
				);
				expect(res.status, path).toBe(404);
			}

			expect(listSpy).not.toHaveBeenCalled();
		});

		it("still redirects extensionless and version directories without trailing slash", async () => {
			const bucket = getMockBucket(env);
			bucket.set("aptrepo/dists/stable/Release", "release");
			bucket.set("plugins/yams_ghidra/0.1.0/plugin.tar.gz", "plugin");

			const dirRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/aptrepo/dists/stable"),
				env,
				ctx,
			);
			expect(dirRes.status).toBe(301);
			expect(dirRes.headers.get("Location")).toBe("/aptrepo/dists/stable/");

			const versionDirRes = await worker.fetch(
				createMockRequest("https://repo.yams.dev/plugins/yams_ghidra/0.1.0"),
				env,
				ctx,
			);
			expect(versionDirRes.status).toBe(301);
			expect(versionDirRes.headers.get("Location")).toBe(
				"/plugins/yams_ghidra/0.1.0/",
			);
		});
	});

	describe("Plugin path boundary isolation", () => {
		it("rejects prefix-confused /plugins-* paths and traversal attempts", async () => {
			const bucket = getMockBucket(env);
			bucket.set("plugins-private/secret", "top-secret");
			bucket.set("latest.json", "root-secret");

			const getSpy = vi.spyOn(bucket, "get");

			const paths = [
				"/plugins-private/secret",
				"/plugins/../latest.json",
				"/plugins/%2e%2e/latest.json",
				"/plugins/yams_ghidra/%2e%2e/%2e%2e/latest.json",
			];

			for (const path of paths) {
				const res = await worker.fetch(createRawPathRequest(path), env, ctx);
				expect(res.status, path).toBe(404);
				expect(await res.text(), path).not.toContain("secret");
			}

			expect(getSpy).not.toHaveBeenCalled();
		});
	});
});
