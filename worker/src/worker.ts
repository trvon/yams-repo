// Cloudflare Worker to serve APT, YUM, and Arch repositories plus latest.json from an R2 bucket.
// Features:
//  - Caches immutable objects aggressively
//  - Adds appropriate Content-Type headers
//  - Supports conditional GET (ETag / If-None-Match)
//  - Normalizes directory listings for repo metadata (optional index)
//  - Simple logging with request id
//  - Basic security headers
//  - Optional GPG public key route (/gpg.key)
//
// Environment bindings (wrangler.toml):
//  REPO_BUCKET: R2 bucket binding containing objects
//  APT_PREFIX: path prefix for debian repo root (e.g., "aptrepo")
//  YUM_PREFIX: path prefix for rpm repo root (e.g., "yumrepo")
//  ARCH_PREFIX: path prefix for arch repo root (e.g., "archrepo")
//  LATEST_MANIFEST: name of manifest file (e.g., "latest.json")
//
// Expected bucket layout (uploaded from release workflow artifacts):
//  aptrepo/
//    dists/stable/Release
//    dists/stable/InRelease (optional if signed)
//    dists/stable/main/binary-amd64/Packages
//    pool/main/y/yams/*.deb
//  yumrepo/
//    repodata/repomd.xml
//    *.rpm
//  archrepo/
//    yams.db
//    yams.db.sig  (optional GPG signature)
//    yams.files
//    yams.files.sig
//    *.pkg.tar.zst
//  latest.json
//  gpg.key   (optional public key for repo verification)
//
// Deployment: wrangler publish

export interface Env {
	REPO_BUCKET: R2Bucket;
	RATE_LIMITER?: RateLimit; // Optional - may not be available in all deployments
	REPOSITORY_CACHE?: Cache; // Test seam; production uses caches.default when available.
	APT_PREFIX: string;
	YUM_PREFIX: string;
	ARCH_PREFIX: string;
	LATEST_MANIFEST: string;
}

type RepositoryChannel = "stable" | "experimental";

interface RepositoryRoute {
	channel: RepositoryChannel;
	key: string;
}

const MUTABLE_CACHE_CONTROL = "public, max-age=0, must-revalidate";
const DEFAULT_CACHE_CONTROL = "public, max-age=300";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const MAX_INSTALL_BODY_BYTES = 4096;
const MAX_INSTALL_FIELD_LENGTH = 128;
const MAX_PLUGIN_SEGMENT_LENGTH = 128;
const PLUGIN_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const FILE_EXTENSION_RE = /^[^./][^/]*\.[a-zA-Z][a-zA-Z0-9]{0,15}$/;
const KNOWN_EXTENSIONLESS_FILES = new Set([
	"InRelease",
	"Release",
	"Packages",
	"Sources",
]);
const DOTTED_PRERELEASE_DIR_RE = /(?:\.g[0-9a-f]{4,}|\.rc\d+)$/i;
const DEFAULT_R2_MAX_PAGES = 10;
const PLUGIN_MANIFEST_BATCH_SIZE = 6;
const SEMVER_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;

const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"X-XSS-Protection": "1; mode=block",
	"Permissions-Policy": "geolocation=(), microphone=(), camera=()",
};

const HTML_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

const TEXT_TYPES: Record<string, string> = {
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	Release: "text/plain; charset=utf-8",
	InRelease: "text/plain; charset=utf-8",
	Packages: "text/plain; charset=utf-8",
	".repo": "text/plain; charset=utf-8",
};

const BINARY_TYPES: Record<string, string> = {
	".deb": "application/vnd.debian.binary-package",
	".rpm": "application/x-rpm",
	".gz": "application/gzip",
	".xz": "application/x-xz",
	".bz2": "application/x-bzip2",
	".zst": "application/zstd",
	".db": "application/gzip",
	".files": "application/gzip",
	".key": "application/pgp-keys",
};

function guessContentType(key: string): string | undefined {
	for (const [ext, ct] of Object.entries(TEXT_TYPES)) {
		if (key.endsWith(ext)) return ct;
	}
	for (const [ext, ct] of Object.entries(BINARY_TYPES)) {
		if (key.endsWith(ext)) return ct;
	}
	if (key.endsWith("/")) return "text/plain; charset=utf-8";
	return undefined;
}

function immutable(path: string): boolean {
	// Repo metadata changes between releases; packages are immutable once published.
	return /(\.deb$|\.rpm$|\.pkg\.tar\.zst$)/.test(path);
}

function addSecurityHeaders(h: Headers) {
	for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v);
}

function notFound(msg: string, cfId?: string) {
	const headers = new Headers({
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	addSecurityHeaders(headers);
	return new Response(JSON.stringify({ error: msg, cfRay: cfId }), {
		status: 404,
		headers,
	});
}

function methodNotAllowed(allow: string, includeCors = false): Response {
	const headers = new Headers();
	addSecurityHeaders(headers);
	if (includeCors) {
		addCorsHeaders(headers);
	}
	headers.set("Allow", allow);
	headers.set("Content-Type", "application/json; charset=utf-8");
	headers.set("Cache-Control", "no-store");
	return new Response(JSON.stringify({ error: "Method not allowed" }), {
		status: 405,
		headers,
	});
}

function maybeStripBodyForHead(req: Request, res: Response): Response {
	if (req.method !== "HEAD" || res.body === null) {
		return res;
	}
	res.body.cancel().catch(() => {});
	return new Response(null, { status: res.status, headers: res.headers });
}

interface ParsedSemver {
	raw: string;
	major: bigint;
	minor: bigint;
	patch: bigint;
	prerelease: Array<bigint | string>;
}

function parseSemver(version: string): ParsedSemver | null {
	const match = SEMVER_RE.exec(version);
	if (!match) return null;

	const prerelease = match[4]
		? match[4]
				.split(".")
				.map((id) => (NUMERIC_ID_RE.test(id) ? BigInt(id) : id))
		: [];

	return {
		raw: version,
		major: BigInt(match[1]),
		minor: BigInt(match[2]),
		patch: BigInt(match[3]),
		prerelease,
	};
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
	if (a.major !== b.major) return a.major < b.major ? -1 : 1;
	if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
	if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

	const aHasPre = a.prerelease.length > 0;
	const bHasPre = b.prerelease.length > 0;
	if (!aHasPre && !bHasPre) return 0;
	// SemVer 2.0.0 §11.3: normal version has higher precedence than pre-release
	if (!aHasPre) return 1;
	if (!bHasPre) return -1;

	const len = Math.min(a.prerelease.length, b.prerelease.length);
	for (let i = 0; i < len; i++) {
		const aId = a.prerelease[i];
		const bId = b.prerelease[i];
		if (aId === bId) continue;

		const aIsNum = typeof aId === "bigint";
		const bIsNum = typeof bId === "bigint";
		if (aIsNum && bIsNum) {
			return aId < bId ? -1 : 1;
		}
		// SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence
		if (aIsNum) return -1;
		if (bIsNum) return 1;
		// SemVer 2.0.0 §11.4.2: non-numeric identifiers compared in ASCII sort order
		return aId < bId ? -1 : 1;
	}

	// SemVer 2.0.0 §11.4.4: larger set of pre-release fields has higher precedence
	if (a.prerelease.length !== b.prerelease.length) {
		return a.prerelease.length < b.prerelease.length ? -1 : 1;
	}
	return 0;
}

function compareSemverDesc(a: ParsedSemver, b: ParsedSemver): number {
	const cmp = compareSemver(b, a);
	if (cmp !== 0) return cmp;
	// Deterministic tie-breaker for equal precedence (e.g., differing build metadata)
	return a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0;
}

function stripWeakPrefix(etag: string): string {
	const trimmed = etag.trim();
	return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
}

function splitIfNoneMatchTags(header: string): string[] {
	const tags: string[] = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < header.length; i++) {
		const ch = header[i];
		if (ch === '"') {
			inQuotes = !inQuotes;
			current += ch;
		} else if (ch === "," && !inQuotes) {
			const trimmed = current.trim();
			if (trimmed.length > 0) {
				tags.push(trimmed);
			}
			current = "";
		} else {
			current += ch;
		}
	}

	const trimmed = current.trim();
	if (trimmed.length > 0) {
		tags.push(trimmed);
	}
	return tags;
}

function ifNoneMatchMatches(
	header: string | null,
	etag: string | null,
): boolean {
	if (!header || !etag) return false;
	const trimmedHeader = header.trim();
	if (!trimmedHeader) return false;
	if (trimmedHeader === "*") return true;

	const targetOpaque = stripWeakPrefix(etag);
	if (!targetOpaque) return false;

	for (const candidate of splitIfNoneMatchTags(trimmedHeader)) {
		if (stripWeakPrefix(candidate) === targetOpaque) {
			return true;
		}
	}
	return false;
}

interface R2ListingResult {
	objects: R2Object[];
	delimitedPrefixes: string[];
	truncated: boolean;
}

async function listAllR2(
	bucket: R2Bucket,
	options: Omit<R2ListOptions, "cursor">,
	maxPages = DEFAULT_R2_MAX_PAGES,
): Promise<R2ListingResult> {
	const objects: R2Object[] = [];
	const seenObjectKeys = new Set<string>();
	const prefixSet = new Set<string>();
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	let truncated = false;

	for (let page = 0; page < maxPages; page++) {
		const listing = await bucket.list(
			cursor ? { ...options, cursor } : options,
		);
		for (const obj of listing.objects) {
			if (!seenObjectKeys.has(obj.key)) {
				seenObjectKeys.add(obj.key);
				objects.push(obj);
			}
		}
		for (const p of listing.delimitedPrefixes) {
			prefixSet.add(p);
		}
		if (!listing.truncated) {
			truncated = false;
			break;
		}
		truncated = true;
		if (!listing.cursor || seenCursors.has(listing.cursor)) {
			break;
		}
		seenCursors.add(listing.cursor);
		cursor = listing.cursor;
	}

	return {
		objects,
		delimitedPrefixes: Array.from(prefixSet),
		truncated,
	};
}

function isLikelyFilePath(key: string): boolean {
	const lastSlash = key.lastIndexOf("/");
	const segment = lastSlash >= 0 ? key.slice(lastSlash + 1) : key;

	// Known extensionless APT/repository metadata files should not trigger
	// directory-redirect R2 list probes on 404.
	if (KNOWN_EXTENSIONLESS_FILES.has(segment)) {
		return true;
	}

	// Direct children of plugins/ (e.g. plugins/com.example.plugin or
	// plugins/yams.pdf) are dotted plugin directories, not files.
	if (
		key.startsWith("plugins/") &&
		key.indexOf("/", "plugins/".length) === -1
	) {
		return false;
	}

	// Avoid false-positive skips on SemVer and dotted nightly/prerelease
	// version directories (e.g. 1.0.0-alpha.beta, 0.11.0-dev.5.g3a4b5c6, 1.0.0.rc1).
	const semverCandidate = segment.startsWith("v") ? segment.slice(1) : segment;
	if (
		parseSemver(semverCandidate) !== null ||
		DOTTED_PRERELEASE_DIR_RE.test(segment)
	) {
		return false;
	}

	// Match a file-like extension starting with a letter (e.g. .deb, .rpm, .xml,
	// .gz, .json, .zst, .sig, .asc, .key) so numeric version directories like
	// "0.1.0" can still redirect to a trailing slash.
	return FILE_EXTENSION_RE.test(segment);
}

function hasReadableBody(obj: R2Object | R2ObjectBody): obj is R2ObjectBody {
	return "body" in obj;
}

function isValidPluginSegment(segment: string): boolean {
	return (
		segment.length > 0 &&
		segment.length <= MAX_PLUGIN_SEGMENT_LENGTH &&
		segment !== "." &&
		segment !== ".." &&
		!segment.includes("..") &&
		PLUGIN_SEGMENT_RE.test(segment)
	);
}

async function serveObjectOrDirectory(
	env: Env,
	key: string,
	displayPath: string,
	req: Request,
	ctx: ExecutionContext,
	channel?: RepositoryChannel,
): Promise<Response> {
	if (req.method !== "GET" && req.method !== "HEAD") {
		return methodNotAllowed("GET, HEAD");
	}
	const isHead = req.method === "HEAD";

	// Check if path ends with / (directory request)
	if (displayPath.endsWith("/")) {
		const acceptJson =
			req.headers.get("Accept")?.includes("application/json") || false;
		return listDirectory(env, key, displayPath, acceptJson, isHead);
	}

	const isImmutable = immutable(key);
	const cache = isImmutable && channel ? repositoryCache(env) : undefined;
	const cacheRequest =
		cache && channel ? immutableCacheRequest(req, channel, key) : undefined;
	if (cache && cacheRequest) {
		const cached = await cache.match(cacheRequest);
		if (cached) {
			const cachedEtag = cached.headers.get("ETag");
			if (ifNoneMatchMatches(req.headers.get("If-None-Match"), cachedEtag)) {
				cached.body?.cancel().catch(() => {});
				return new Response(null, { status: 304, headers: cached.headers });
			}
			if (isHead) {
				cached.body?.cancel().catch(() => {});
				return new Response(null, {
					status: cached.status,
					headers: cached.headers,
				});
			}
			return cached;
		}
	}

	// Fetch metadata only for HEAD; fetch full object for GET
	const obj: R2Object | R2ObjectBody | null = isHead
		? await env.REPO_BUCKET.head(key)
		: await env.REPO_BUCKET.get(key);

	// If object not found, check if this should be a directory redirect
	if (!obj) {
		if (!isLikelyFilePath(key)) {
			// Pure existence check: omit delimiter so R2 stops at the first matching key
			const listing = await env.REPO_BUCKET.list({
				prefix: key.endsWith("/") ? key : key + "/",
				limit: 1,
			});

			if (listing.objects.length > 0) {
				// This is a directory, redirect to add trailing slash
				const redirectHeaders = new Headers({ Location: displayPath + "/" });
				addSecurityHeaders(redirectHeaders);
				return new Response(null, {
					status: 301,
					headers: redirectHeaders,
				});
			}
		}

		return notFound("object not found", req.headers.get("CF-Ray") || undefined);
	}

	const headers = new Headers();
	addSecurityHeaders(headers);

	const ct = guessContentType(key) || "application/octet-stream";
	headers.set("Content-Type", ct);

	// Only versioned package payloads enter the Cache API. Mutable repository
	// metadata must revalidate against its channel-specific R2 key.
	headers.set(
		"Cache-Control",
		isImmutable
			? IMMUTABLE_CACHE_CONTROL
			: channel
				? MUTABLE_CACHE_CONTROL
				: DEFAULT_CACHE_CONTROL,
	);

	// ETag / conditional — use httpEtag from R2 (always set); never read body for ETag
	const etag = obj.httpEtag || `W/"${obj.size}"`;
	headers.set("ETag", etag);
	if (obj.size !== undefined) {
		headers.set("Content-Length", String(obj.size));
	}
	if (ifNoneMatchMatches(req.headers.get("If-None-Match"), etag)) {
		// Must cancel the body to avoid resource leak
		if (hasReadableBody(obj)) {
			obj.body?.cancel?.().catch(() => {});
		}
		return new Response(null, { status: 304, headers });
	}

	if (isHead || !hasReadableBody(obj)) {
		return new Response(null, { status: 200, headers });
	}

	const response = new Response(obj.body, {
		status: 200,
		headers,
	});
	if (cache && cacheRequest) {
		ctx.waitUntil(
			cache.put(cacheRequest, response.clone()).catch((error: unknown) => {
				console.warn("Immutable repository cache put failed:", error);
			}),
		);
	}
	return response;
}

function normalizePath(p: string): string {
	if (p.startsWith("/")) p = p.slice(1);
	return p;
}

function rawPathname(requestUrl: string): string {
	const authority = requestUrl.indexOf("://");
	if (authority < 0) return new URL(requestUrl, "https://repository.invalid").pathname;
	const pathStart = requestUrl.indexOf("/", authority + 3);
	if (pathStart < 0) return "/";
	const queryStart = requestUrl.indexOf("?", pathStart);
	const fragmentStart = requestUrl.indexOf("#", pathStart);
	const pathEnd = Math.min(
		queryStart < 0 ? requestUrl.length : queryStart,
		fragmentStart < 0 ? requestUrl.length : fragmentStart,
	);
	return requestUrl.slice(pathStart, pathEnd);
}

function hasPathBoundary(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

function isRepositoryCandidate(path: string): boolean {
	return [
		"/aptrepo",
		"/yumrepo",
		"/archrepo",
		"/latest.json",
		"/gpg.key",
		"/experimental",
	].some((prefix) => path.startsWith(prefix));
}

function isUnsafeRepositoryPath(path: string): boolean {
	return (
		path.includes("%") ||
		path.includes("\\") ||
		path.split("/").some((part) => part === "." || part === "..")
	);
}

function repositoryKey(prefix: string, routePrefix: string, path: string): string {
	return normalizePath(`${prefix}${path.slice(routePrefix.length)}`);
}

function resolveRepositoryRoute(path: string, env: Env): RepositoryRoute | null {
	if (isRepositoryCandidate(path) && isUnsafeRepositoryPath(path)) return null;

	const latestManifest = env.LATEST_MANIFEST || "latest.json";

	if (path === "/experimental/latest.json") {
		return {
			channel: "experimental",
			key: `experimental/${latestManifest}`,
		};
	}

	const experimentalRoutes = [
		["/experimental/aptrepo", env.APT_PREFIX],
		["/experimental/yumrepo", env.YUM_PREFIX],
		["/experimental/archrepo", env.ARCH_PREFIX],
	] as const;
	for (const [routePrefix, objectPrefix] of experimentalRoutes) {
		if (hasPathBoundary(path, routePrefix)) {
			return {
				channel: "experimental",
				key: `experimental/${repositoryKey(objectPrefix, routePrefix, path)}`,
			};
		}
	}

	if (path === "/latest.json") {
		return { channel: "stable", key: latestManifest };
	}
	if (path === "/gpg.key") {
		return { channel: "stable", key: "gpg.key" };
	}

	const stableRoutes = [
		["/aptrepo", env.APT_PREFIX],
		["/yumrepo", env.YUM_PREFIX],
		["/archrepo", env.ARCH_PREFIX],
	] as const;
	for (const [routePrefix, objectPrefix] of stableRoutes) {
		if (hasPathBoundary(path, routePrefix)) {
			return {
				channel: "stable",
				key: repositoryKey(objectPrefix, routePrefix, path),
			};
		}
	}
	return null;
}

function repositoryCache(env: Env): Cache | undefined {
	if (env.REPOSITORY_CACHE) return env.REPOSITORY_CACHE;
	return typeof caches === "undefined" ? undefined : caches.default;
}

function immutableCacheRequest(
	req: Request,
	channel: RepositoryChannel,
	key: string,
): Request {
	const url = new URL(req.url);
	const encodedKey = key.split("/").map(encodeURIComponent).join("/");
	url.pathname = `/__yams_repository_cache/${channel}/${encodedKey}`;
	url.search = "";
	return new Request(url.toString(), { method: "GET" });
}

function pluginListCacheRequest(req: Request): Request {
	const url = new URL(req.url);
	url.pathname = "/__yams_plugin_cache/v1/plugins";
	url.search = "";
	return new Request(url.toString(), { method: "GET" });
}

function escapeHtml(unsafe: string): string {
	return unsafe
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

function encodePathForHref(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

function formatBytes(bytes: number): string {
	if (bytes === 0) return "0 B";
	const k = 1024;
	const sizes = ["B", "KB", "MB", "GB"];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

async function listDirectory(
	env: Env,
	prefix: string,
	displayPath: string,
	acceptJson: boolean,
	isHead = false,
): Promise<Response> {
	// Ensure prefix doesn't start with /
	const normalizedPrefix = normalizePath(prefix);

	if (isHead) {
		// Pure existence check: omit delimiter so R2 stops at the first matching key
		const listing = await env.REPO_BUCKET.list({
			prefix: normalizedPrefix,
			limit: 1,
		});

		if (listing.objects.length === 0) {
			return notFound("directory not found");
		}

		const headers = new Headers();
		addSecurityHeaders(headers);
		headers.set("Vary", "Accept");
		headers.set("Cache-Control", MUTABLE_CACHE_CONTROL);
		headers.set(
			"Content-Type",
			acceptJson
				? "application/json; charset=utf-8"
				: "text/html; charset=utf-8",
		);
		if (!acceptJson) {
			headers.set("Content-Security-Policy", HTML_CSP);
		}
		return new Response(null, { status: 200, headers });
	}

	// List objects with delimiter across pages (bounded) to get "directory-like" structure
	const listing = await listAllR2(env.REPO_BUCKET, {
		prefix: normalizedPrefix,
		delimiter: "/",
	});

	if (listing.objects.length === 0 && listing.delimitedPrefixes.length === 0) {
		return notFound("directory not found");
	}

	// Extract just the filenames/dirnames from the full keys, filtering out
	// zero-length folder marker objects (key === normalizedPrefix).
	const files = listing.objects
		.map((obj) => ({
			name: obj.key.substring(normalizedPrefix.length),
			size: obj.size,
			modified: obj.uploaded,
			isDir: false,
		}))
		.filter((entry) => entry.name.length > 0);

	const dirs = listing.delimitedPrefixes
		.map((prefix) => ({
			name: prefix.substring(normalizedPrefix.length),
			size: 0,
			modified: new Date(),
			isDir: true,
		}))
		.filter((entry) => entry.name.length > 0);

	// Sort: directories first, then files (alphabetically)
	const allEntries = [
		...dirs.sort((a, b) => a.name.localeCompare(b.name)),
		...files.sort((a, b) => a.name.localeCompare(b.name)),
	];

	const headers = new Headers();
	addSecurityHeaders(headers);
	headers.set("Vary", "Accept");
	headers.set("Cache-Control", MUTABLE_CACHE_CONTROL);

	// Content negotiation
	if (acceptJson) {
		headers.set("Content-Type", "application/json; charset=utf-8");
		return new Response(
			JSON.stringify(
				{
					path: displayPath,
					files: allEntries.map((e) => e.name),
				},
				null,
				2,
			),
			{ headers },
		);
	}

	// Generate HTML listing
	const breadcrumbs = generateBreadcrumbs(displayPath);
	const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Index of ${escapeHtml(displayPath)}</title>
  <style>
    body { font-family: monospace; margin: 2em; background: #f5f5f5; }
    h1 { border-bottom: 2px solid #333; padding-bottom: 0.5em; }
    .breadcrumb { margin: 1em 0; font-size: 0.9em; }
    .breadcrumb a { color: #0066cc; text-decoration: none; }
    .breadcrumb a:hover { text-decoration: underline; }
    table { border-collapse: collapse; width: 100%; background: white; }
    th { text-align: left; padding: 0.5em; background: #e0e0e0; border-bottom: 2px solid #333; }
    td { padding: 0.5em; border-bottom: 1px solid #ddd; }
    tr:hover { background: #f9f9f9; }
    .name a { color: #0066cc; text-decoration: none; }
    .name a:hover { text-decoration: underline; }
    .dir { font-weight: bold; }
    .size { text-align: right; }
    .modified { color: #666; }
  </style>
</head>
<body>
  <h1>Index of ${escapeHtml(displayPath)}</h1>
  ${breadcrumbs}
  <table>
    <thead>
      <tr>
        <th>Name</th>
        <th class="size">Size</th>
        <th class="modified">Last Modified</th>
      </tr>
    </thead>
    <tbody>
      ${
				displayPath !== "/"
					? `
      <tr>
        <td class="name dir"><a href="../">../</a></td>
        <td class="size">-</td>
        <td class="modified">Parent Directory</td>
      </tr>`
					: ""
			}
      ${allEntries
				.map(
					(entry) => `
      <tr>
        <td class="name ${entry.isDir ? "dir" : ""}">
          <a href="${escapeHtml(encodePathForHref(entry.name))}">${escapeHtml(entry.name)}</a>
        </td>
        <td class="size">${entry.isDir ? "-" : formatBytes(entry.size)}</td>
        <td class="modified">${entry.isDir ? "-" : entry.modified.toISOString().replace("T", " ").substring(0, 19)}</td>
      </tr>`,
				)
				.join("")}
    </tbody>
  </table>
</body>
</html>`;

	headers.set("Content-Type", "text/html; charset=utf-8");
	headers.set("Content-Security-Policy", HTML_CSP);
	return new Response(html, { headers });
}

function generateBreadcrumbs(path: string): string {
	if (path === "/") return "";

	const parts = path.split("/").filter((p) => p.length > 0);
	const breadcrumbs = ['<div class="breadcrumb"><a href="/">Home</a>'];

	let currentPath = "";
	for (const part of parts) {
		currentPath += "/" + encodeURIComponent(part);
		breadcrumbs.push(
			` / <a href="${escapeHtml(currentPath)}/">${escapeHtml(part)}</a>`,
		);
	}

	breadcrumbs.push("</div>");
	return breadcrumbs.join("");
}

function shouldRateLimit(path: string): boolean {
	// Rate-limit all R2-backed repository, plugin, and API routes (including
	// directory listings and mutable metadata) while leaving the static root
	// service index exempt.
	return (
		hasPathBoundary(path, "/api") ||
		hasPathBoundary(path, "/aptrepo") ||
		hasPathBoundary(path, "/yumrepo") ||
		hasPathBoundary(path, "/archrepo") ||
		hasPathBoundary(path, "/experimental") ||
		hasPathBoundary(path, "/plugins") ||
		path === "/latest.json" ||
		path === "/gpg.key"
	);
}

function rateLimitExceeded(includeCors = false): Response {
	const headers = new Headers({
		"Content-Type": "application/json; charset=utf-8",
		"Retry-After": "60",
		"Cache-Control": "no-store",
	});
	addSecurityHeaders(headers);
	if (includeCors) {
		addCorsHeaders(headers);
	}
	return new Response(
		JSON.stringify({
			error: "Rate limit exceeded",
			message: "Too many requests. Please try again later.",
			retry_after: 60,
		}),
		{
			status: 429,
			headers,
		},
	);
}

const CORS_ALLOW_ORIGIN = "https://repo.yamsmemory.ai";

function addCorsHeaders(headers: Headers): void {
	headers.set("Access-Control-Allow-Origin", CORS_ALLOW_ORIGIN);
	headers.set("Vary", "Origin");
	headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
	headers.set("Access-Control-Allow-Headers", "Content-Type");
}

type ParseManifestResult =
	| { ok: true; manifest: Record<string, unknown> }
	| { ok: false; error: string; detail?: string };

function parsePluginManifest(
	manifestText: string,
	manifestKey: string,
): ParseManifestResult {
	try {
		const parsed = JSON.parse(manifestText) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { ok: true, manifest: parsed as Record<string, unknown> };
		}
		return {
			ok: false,
			error: `Plugin manifest '${manifestKey}' is not a JSON object`,
		};
	} catch (error) {
		return {
			ok: false,
			error: `Plugin manifest '${manifestKey}' is invalid JSON`,
			detail: String(error),
		};
	}
}

function invalidManifestResponse(
	parsed: Extract<ParseManifestResult, { ok: false }>,
): Response {
	if (parsed.detail) {
		console.warn(parsed.error, parsed.detail);
	} else {
		console.warn(parsed.error);
	}
	return jsonResponse({ error: "Invalid plugin manifest" }, 502);
}

function jsonResponse(
	data: unknown,
	status = 200,
	cacheMaxAge?: number,
): Response {
	const headers = new Headers();
	addSecurityHeaders(headers);
	addCorsHeaders(headers);
	headers.set("Content-Type", "application/json; charset=utf-8");
	if (status >= 400) {
		headers.set(
			"Cache-Control",
			cacheMaxAge !== undefined && cacheMaxAge > 0
				? `public, max-age=${cacheMaxAge}`
				: "no-store",
		);
	} else {
		const maxAge = cacheMaxAge ?? 300;
		headers.set("Cache-Control", `public, max-age=${maxAge}`);
	}
	return new Response(JSON.stringify(data, null, 2), { status, headers });
}

async function handlePluginApiList(
	env: Env,
	req: Request,
	ctx: ExecutionContext,
): Promise<Response> {
	const cache = repositoryCache(env);
	const cacheRequest = cache ? pluginListCacheRequest(req) : undefined;
	if (cache && cacheRequest) {
		const cached = await cache.match(cacheRequest);
		if (cached) {
			return cached;
		}
	}

	// List all plugins across pages (bounded) by finding manifest.json files in plugins/*
	const listing = await listAllR2(env.REPO_BUCKET, {
		prefix: "plugins/",
		delimiter: "/",
	});

	const pluginNames = listing.delimitedPrefixes
		.map((prefix) => prefix.slice("plugins/".length).replace(/\/$/, ""))
		.filter((name) => name.length > 0 && !name.includes("/"));

	const plugins: Array<{
		name: unknown;
		version: unknown;
		description: unknown;
		downloads: number;
	}> = [];
	let hadFetchError = false;

	// Fetch manifests with bounded concurrency; skip individual missing/malformed manifests
	for (let i = 0; i < pluginNames.length; i += PLUGIN_MANIFEST_BATCH_SIZE) {
		const batch = pluginNames.slice(i, i + PLUGIN_MANIFEST_BATCH_SIZE);
		const batchResults = await Promise.all(
			batch.map(async (pluginName) => {
				const manifestKey = `plugins/${pluginName}/manifest.json`;
				try {
					const manifestObj = await env.REPO_BUCKET.get(manifestKey);
					if (!manifestObj) {
						console.warn(
							`Skipping plugin '${pluginName}': missing ${manifestKey}`,
						);
						return null;
					}
					const manifestText = await manifestObj.text();
					const parsed = parsePluginManifest(manifestText, manifestKey);
					if (!parsed.ok) {
						console.warn(
							`Skipping plugin '${pluginName}': ${parsed.error}`,
							parsed.detail ?? "",
						);
						return null;
					}
					const { manifest } = parsed;
					return {
						name: manifest.name,
						version: manifest.version,
						description: manifest.description,
						downloads:
							typeof manifest.downloads === "number" ? manifest.downloads : 0,
					};
				} catch (error) {
					hadFetchError = true;
					console.warn(
						`Skipping plugin '${pluginName}': failed to load ${manifestKey}:`,
						error,
					);
					return null;
				}
			}),
		);

		for (const plugin of batchResults) {
			if (plugin) {
				plugins.push(plugin);
			}
		}
	}

	const response = jsonResponse({ plugins }, 200, hadFetchError ? 0 : 60);
	if (hadFetchError) {
		response.headers.set("Cache-Control", "no-store");
	}
	if (cache && cacheRequest && !hadFetchError) {
		ctx.waitUntil(
			cache.put(cacheRequest, response.clone()).catch((error: unknown) => {
				console.warn("Plugin list cache put failed:", error);
			}),
		);
	}
	return response;
}

async function handlePluginApiGet(
	env: Env,
	pluginName: string,
): Promise<Response> {
	const manifestKey = `plugins/${pluginName}/manifest.json`;
	const manifestObj = await env.REPO_BUCKET.get(manifestKey);

	if (!manifestObj) {
		return jsonResponse({ error: `Plugin '${pluginName}' not found` }, 404);
	}

	const manifestText = await manifestObj.text();
	const parsed = parsePluginManifest(manifestText, manifestKey);
	if (!parsed.ok) return invalidManifestResponse(parsed);
	return jsonResponse(parsed.manifest, 200, 3600); // Cache 1 hour
}

async function listPluginSemverVersions(
	env: Env,
	pluginName: string,
): Promise<string[]> {
	const basePrefix = `plugins/${pluginName}/`;
	const listing = await listAllR2(env.REPO_BUCKET, {
		prefix: basePrefix,
		delimiter: "/",
	});

	const parsedVersions: ParsedSemver[] = [];
	for (const prefix of listing.delimitedPrefixes) {
		if (!prefix.startsWith(basePrefix) || !prefix.endsWith("/")) {
			continue;
		}
		const dirName = prefix.slice(basePrefix.length, -1);
		if (!dirName || dirName.includes("/")) {
			continue;
		}
		const parsed = parseSemver(dirName);
		if (parsed) {
			parsedVersions.push(parsed);
		}
	}

	parsedVersions.sort(compareSemverDesc);
	return parsedVersions.map((v) => v.raw);
}

async function handlePluginApiVersions(
	env: Env,
	pluginName: string,
): Promise<Response> {
	const versions = await listPluginSemverVersions(env, pluginName);

	if (versions.length === 0) {
		return jsonResponse(
			{ error: `No versions found for plugin '${pluginName}'` },
			404,
		);
	}

	return jsonResponse({ versions }, 200, 300);
}

async function handlePluginApiVersion(
	env: Env,
	pluginName: string,
	version: string,
	cacheMaxAge = 86400,
): Promise<Response> {
	const manifestKey = `plugins/${pluginName}/${version}/manifest.json`;
	const manifestObj = await env.REPO_BUCKET.get(manifestKey);

	if (!manifestObj) {
		return jsonResponse(
			{ error: `Version '${version}' not found for plugin '${pluginName}'` },
			404,
		);
	}

	const manifestText = await manifestObj.text();
	const parsed = parsePluginManifest(manifestText, manifestKey);
	if (!parsed.ok) return invalidManifestResponse(parsed);
	return jsonResponse(parsed.manifest, 200, cacheMaxAge);
}

async function handlePluginApiLatest(
	env: Env,
	pluginName: string,
): Promise<Response> {
	const versions = await listPluginSemverVersions(env, pluginName);

	if (versions.length === 0) {
		return jsonResponse({ error: `Plugin '${pluginName}' not found` }, 404);
	}

	// Skip incomplete version folders whose manifest.json is missing
	for (const version of versions) {
		const response = await handlePluginApiVersion(env, pluginName, version, 60);
		if (response.status !== 404) {
			return response;
		}
		response.body?.cancel().catch(() => {});
	}

	return jsonResponse({ error: `Plugin '${pluginName}' not found` }, 404);
}

type ReadBodyResult =
	| { ok: true; text: string }
	| { ok: false; status: 400 | 413; error: string };

async function readBoundedTextBody(
	req: Request,
	maxBytes: number,
): Promise<ReadBodyResult> {
	const contentLengthHeader = req.headers.get("Content-Length");
	if (contentLengthHeader !== null) {
		const trimmed = contentLengthHeader.trim();
		if (!/^\d+$/.test(trimmed)) {
			return { ok: false, status: 400, error: "Invalid Content-Length header" };
		}
		const declaredLength = Number(trimmed);
		if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
			return {
				ok: false,
				status: 413,
				error: `Payload too large (max ${maxBytes} bytes)`,
			};
		}
	}

	if (!req.body) {
		return { ok: true, text: "" };
	}

	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {});
				return {
					ok: false,
					status: 413,
					error: `Payload too large (max ${maxBytes} bytes)`,
				};
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return { ok: true, text: new TextDecoder().decode(combined) };
}

function isValidInstallField(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= MAX_INSTALL_FIELD_LENGTH
	);
}

async function handlePluginApiInstall(req: Request): Promise<Response> {
	const readResult = await readBoundedTextBody(req, MAX_INSTALL_BODY_BYTES);
	if (!readResult.ok) {
		return jsonResponse({ error: readResult.error }, readResult.status);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readResult.text) as unknown;
	} catch {
		return jsonResponse({ error: "Invalid JSON body" }, 400);
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return jsonResponse(
			{
				error:
					"Invalid request body. Required: version, platform, yams_version",
			},
			400,
		);
	}

	const body = parsed as Record<string, unknown>;
	if (
		!isValidInstallField(body.version) ||
		!isValidInstallField(body.platform) ||
		!isValidInstallField(body.yams_version)
	) {
		return jsonResponse(
			{
				error:
					"Invalid request body. Required non-empty strings (max 128 chars): version, platform, yams_version",
			},
			400,
		);
	}

	// Track installation metrics (in production, this would update a counter in R2 or KV)
	return jsonResponse({ success: true }, 200, 0);
}

async function handlePluginApi(
	env: Env,
	req: Request,
	ctx: ExecutionContext,
	pathParts: string[],
): Promise<Response> {
	// Handle OPTIONS preflight
	if (req.method === "OPTIONS") {
		const headers = new Headers();
		addSecurityHeaders(headers);
		addCorsHeaders(headers);
		headers.set("Access-Control-Max-Age", "86400");
		return new Response(null, { status: 204, headers });
	}

	// /api/v1/plugins
	if (pathParts.length === 0) {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return methodNotAllowed("GET, HEAD", true);
		}
		return handlePluginApiList(env, req, ctx);
	}

	if (pathParts.length > 2) {
		return jsonResponse({ error: "Unknown API endpoint" }, 404);
	}

	const pluginName = pathParts[0];
	if (!isValidPluginSegment(pluginName)) {
		return jsonResponse({ error: "Invalid plugin name" }, 400);
	}

	// /api/v1/plugins/:name
	if (pathParts.length === 1) {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return methodNotAllowed("GET, HEAD", true);
		}
		return handlePluginApiGet(env, pluginName);
	}

	const action = pathParts[1];

	// /api/v1/plugins/:name/install
	if (action === "install") {
		if (req.method !== "POST") {
			return methodNotAllowed("POST", true);
		}
		return handlePluginApiInstall(req);
	}

	// /api/v1/plugins/:name/versions
	if (action === "versions") {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return methodNotAllowed("GET, HEAD", true);
		}
		return handlePluginApiVersions(env, pluginName);
	}

	// /api/v1/plugins/:name/latest
	if (action === "latest") {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return methodNotAllowed("GET, HEAD", true);
		}
		return handlePluginApiLatest(env, pluginName);
	}

	// /api/v1/plugins/:name/:version
	if (!isValidPluginSegment(action)) {
		return jsonResponse({ error: "Invalid plugin version" }, 400);
	}
	if (req.method !== "GET" && req.method !== "HEAD") {
		return methodNotAllowed("GET, HEAD", true);
	}
	return handlePluginApiVersion(env, pluginName, action);
}

async function handleRequest(
	req: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const url = new URL(req.url);
	const path = url.pathname;
	const repositoryPath = rawPathname(req.url);

	// Apply rate limiting for R2-backed repository, plugin, and API endpoints.
	// Skip OPTIONS preflight requests so browser CORS negotiation is not blocked.
	if (req.method !== "OPTIONS" && shouldRateLimit(path) && env.RATE_LIMITER) {
		try {
			const clientIp = req.headers.get("CF-Connecting-IP") || "unknown";
			const { success } = await env.RATE_LIMITER.limit({ key: clientIp });
			if (!success) {
				return rateLimitExceeded(hasPathBoundary(path, "/api"));
			}
		} catch (e) {
			// Rate limiter binding may not be configured; allow request through
			console.warn("Rate limiter error (allowing request):", e);
		}
	}

	if (path === "/" || path === "") {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return methodNotAllowed("GET, HEAD");
		}
		const body = JSON.stringify(
			{
				service: "yams-repo",
				endpoints: {
					apt: "/aptrepo",
					yum: "/yumrepo",
					arch: "/archrepo",
					manifest: "/latest.json",
					gpg_key: "/gpg.key",
				},
			},
			null,
			2,
		);
		const headers = new Headers({
			"Content-Type": "application/json; charset=utf-8",
		});
		addSecurityHeaders(headers);
		return new Response(req.method === "HEAD" ? null : body, { headers });
	}

	const repositoryRoute = resolveRepositoryRoute(repositoryPath, env);
	if (repositoryRoute) {
		return serveObjectOrDirectory(
			env,
			repositoryRoute.key,
			repositoryPath,
			req,
			ctx,
			repositoryRoute.channel,
		);
	}
	if (isRepositoryCandidate(repositoryPath)) {
		return notFound("unknown route", req.headers.get("CF-Ray") || undefined);
	}

	// Plugin Registry API
	if (hasPathBoundary(path, "/api/v1/plugins")) {
		if (
			!hasPathBoundary(repositoryPath, "/api/v1/plugins") ||
			isUnsafeRepositoryPath(repositoryPath)
		) {
			return jsonResponse({ error: "Unknown API endpoint" }, 404);
		}
		const suffix = path.slice("/api/v1/plugins".length);
		const apiPath = suffix.startsWith("/") ? suffix.slice(1) : suffix;
		const pathParts = apiPath.length > 0 ? apiPath.split("/") : [];
		return handlePluginApi(env, req, ctx, pathParts);
	}

	// Plugin repo paths (file downloads)
	if (hasPathBoundary(repositoryPath, "/plugins")) {
		if (isUnsafeRepositoryPath(repositoryPath)) {
			return notFound("unknown route", req.headers.get("CF-Ray") || undefined);
		}
		const key = normalizePath(repositoryPath);
		return serveObjectOrDirectory(env, key, repositoryPath, req, ctx);
	}

	return notFound("unknown route", req.headers.get("CF-Ray") || undefined);
}

export default {
	async fetch(
		req: Request,
		env: Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		try {
			return maybeStripBodyForHead(req, await handleRequest(req, env, ctx));
		} catch (err) {
			const cfRay = req.headers.get("CF-Ray") || undefined;
			console.error("Worker unhandled error:", { cfRay, error: err });
			const headers = new Headers({
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": "no-store",
			});
			addSecurityHeaders(headers);
			return maybeStripBodyForHead(
				req,
				new Response(JSON.stringify({ error: "Internal Server Error" }), {
					status: 500,
					headers,
				}),
			);
		}
	},
};
