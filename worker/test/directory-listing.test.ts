import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker from '../src/worker';
import { createMockEnv, createMockRequest, MockExecutionContext, getMockBucket } from './mocks';
import type { Env } from '../src/worker';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObject = any;

describe('Directory Listing', () => {
  let env: Env;
  let ctx: MockExecutionContext;

  beforeEach(() => {
    env = createMockEnv();
    ctx = new MockExecutionContext();
  });

  describe('APT repository listing', () => {
    it('should list files when directory path has trailing slash', async () => {
      // Setup directory structure
      getMockBucket(env).set('aptrepo/dists/stable/Release', 'test');
      getMockBucket(env).set('aptrepo/dists/stable/InRelease', 'test');
      getMockBucket(env).set('aptrepo/dists/stable/main/binary-amd64/Packages', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/dists/stable/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');

      const html = await res.text();
      expect(html).toContain('Index of /aptrepo/dists/stable/');
      expect(html).toContain('Release');
      expect(html).toContain('InRelease');
      expect(html).toContain('main/');
    });

    it('should redirect to trailing slash for directory', async () => {
      getMockBucket(env).set('aptrepo/dists/stable/Release', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/dists/stable');
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(301);
      expect(res.headers.get('Location')).toBe('/aptrepo/dists/stable/');
    });

    it('should include parent directory link', async () => {
      getMockBucket(env).set('aptrepo/dists/stable/Release', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/dists/stable/');
      const res = await worker.fetch(req, env, ctx);

      const html = await res.text();
      expect(html).toContain('../');
      expect(html).toContain('Parent Directory');
    });

    it('should show file sizes and timestamps', async () => {
      getMockBucket(env).set('aptrepo/pool/main/y/yams/yams_1.0.0_amd64.deb', new ArrayBuffer(2048000));

      const req = createMockRequest('https://repo.yams.dev/aptrepo/pool/main/y/yams/');
      const res = await worker.fetch(req, env, ctx);

      const html = await res.text();
      expect(html).toContain('yams_1.0.0_amd64.deb');
      expect(html).toMatch(/\d+(\.\d+)?\s*(KB|MB|GB)/); // Size format
    });

    it('should sort directories before files', async () => {
      getMockBucket(env).set('aptrepo/test/file1.txt', 'test');
      getMockBucket(env).set('aptrepo/test/subdir/file2.txt', 'test');
      getMockBucket(env).set('aptrepo/test/anotherfile.txt', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/test/');
      const res = await worker.fetch(req, env, ctx);

      const html = await res.text();
      const subdirIndex = html.indexOf('subdir/');
      const file1Index = html.indexOf('file1.txt');
      expect(subdirIndex).toBeLessThan(file1Index);
    });
  });

  describe('YUM repository listing', () => {
    it('should list YUM repo files', async () => {
      getMockBucket(env).set('yumrepo/repodata/repomd.xml', 'test');
      getMockBucket(env).set('yumrepo/yams-1.0.0-1.x86_64.rpm', new ArrayBuffer(1024));

      const req = createMockRequest('https://repo.yams.dev/yumrepo/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('repodata/');
      expect(html).toContain('yams-1.0.0-1.x86_64.rpm');
    });
  });

  describe('Plugin repository listing', () => {
    it('should list plugin manifests', async () => {
      getMockBucket(env).set('plugins/yams_ghidra/0.1.0/manifest.json', '{}');
      getMockBucket(env).set('plugins/yams_pdf/0.2.0/manifest.json', '{}');

      const req = createMockRequest('https://repo.yams.dev/plugins/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('yams_ghidra/');
      expect(html).toContain('yams_pdf/');
    });

    it('should list plugin versions', async () => {
      getMockBucket(env).set('plugins/yams_ghidra/0.1.0/plugin.tar.gz', new ArrayBuffer(1024));
      getMockBucket(env).set('plugins/yams_ghidra/0.2.0/plugin.tar.gz', new ArrayBuffer(1024));

      const req = createMockRequest('https://repo.yams.dev/plugins/yams_ghidra/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('0.1.0/');
      expect(html).toContain('0.2.0/');
    });
  });

  describe('HTML generation', () => {
    it('should include security headers and CSP on HTML directory listings', async () => {
      getMockBucket(env).set('aptrepo/test.txt', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('X-Frame-Options')).toBe('DENY');
      expect(res.headers.get('Content-Security-Policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      );

      // HEAD HTML listing should match CSP header
      const headRes = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/', { method: 'HEAD' }),
        env,
        ctx,
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('Content-Security-Policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      );

      // JSON directory listing should not attach HTML CSP
      const jsonRes = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/', {
          headers: { Accept: 'application/json' },
        }),
        env,
        ctx,
      );
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get('Content-Security-Policy')).toBeNull();
    });

    it('should escape HTML in filenames and URL-encode special characters in entry and breadcrumb hrefs', async () => {
      const bucket = getMockBucket(env);
      bucket.set('aptrepo/<script>alert(1)</script>.txt', 'test');
      bucket.set('aptrepo/file #1?a=b&c="d"\'e.txt', 'test');
      bucket.set("aptrepo/sub dir's #1/nested.txt", 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/');
      const res = await worker.fetch(req, env, ctx);

      const html = await res.text();
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;');
      expect(html).toContain(
        'href="file%20%231%3Fa%3Db%26c%3D%22d%22&#039;e.txt"',
      );
      expect(html).toContain('href="sub%20dir&#039;s%20%231/"');

      // Breadcrumbs with special characters in raw path segments
      bucket.set('aptrepo/a"b\'c/file.txt', 'test');
      const rawReq = createMockRequest('https://repo.yams.dev/');
      Object.defineProperty(rawReq, 'url', {
        value: 'https://repo.yams.dev/aptrepo/a"b\'c/',
      });
      const crumbRes = await worker.fetch(rawReq, env, ctx);
      expect(crumbRes.status).toBe(200);
      const crumbHtml = await crumbRes.text();
      expect(crumbHtml).toContain(
        '<a href="/aptrepo/a%22b&#039;c/">a&quot;b&#039;c</a>',
      );
      expect(crumbHtml).not.toContain('href="/aptrepo/a"');
    });

    it('should include breadcrumb navigation', async () => {
      getMockBucket(env).set('aptrepo/dists/stable/main/binary-amd64/Packages', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/dists/stable/main/');
      const res = await worker.fetch(req, env, ctx);

      const html = await res.text();
      expect(html).toContain('/aptrepo/');
      expect(html).toContain('/aptrepo/dists/');
      expect(html).toContain('/aptrepo/dists/stable/');
    });

    it('should return 404 for empty directories', async () => {
      const req = createMockRequest('https://repo.yams.dev/aptrepo/nonexistent/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(404);
    });
  });

  describe('Accept header negotiation', () => {
    it('should return JSON when Accept: application/json', async () => {
      getMockBucket(env).set('aptrepo/test.txt', 'test');
      getMockBucket(env).set('aptrepo/subdir/file.txt', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/', {
        headers: { Accept: 'application/json' },
      });
      const res = await worker.fetch(req, env, ctx);

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
      expect(res.headers.get('Vary')).toBe('Accept');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');

      const json = await res.json() as JsonObject;
      expect(json).toHaveProperty('path');
      expect(json).toHaveProperty('files');
      expect(json.files).toContain('test.txt');
      expect(json.files).toContain('subdir/');
    });

    it('should return HTML by default with Vary: Accept and revalidation Cache-Control', async () => {
      getMockBucket(env).set('aptrepo/test.txt', 'test');

      const req = createMockRequest('https://repo.yams.dev/aptrepo/');
      const res = await worker.fetch(req, env, ctx);

      expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('Vary')).toBe('Accept');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    });

    it('sets Vary: Accept and Cache-Control on HEAD directory listings without delimiter', async () => {
      const bucket = getMockBucket(env);
      bucket.set('aptrepo/subdir/file.txt', 'test');
      const listSpy = vi.spyOn(bucket, 'list');

      const htmlHead = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/', { method: 'HEAD' }),
        env,
        ctx,
      );
      expect(htmlHead.status).toBe(200);
      expect(htmlHead.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(htmlHead.headers.get('Vary')).toBe('Accept');
      expect(htmlHead.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
      expect(await htmlHead.text()).toBe('');

      const jsonHead = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/', {
          method: 'HEAD',
          headers: { Accept: 'application/json' },
        }),
        env,
        ctx,
      );
      expect(jsonHead.status).toBe(200);
      expect(jsonHead.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
      expect(jsonHead.headers.get('Vary')).toBe('Accept');
      expect(jsonHead.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
      expect(await jsonHead.text()).toBe('');

      expect(listSpy).toHaveBeenCalledTimes(2);
      for (const call of listSpy.mock.calls) {
        expect(call[0]?.limit).toBe(1);
        expect(call[0]?.delimiter).toBeUndefined();
      }
    });
  });

  describe('Pagination and folder markers', () => {
    it('paginates directory listings across multiple R2 pages', async () => {
      const bucket = getMockBucket(env);
      bucket.setPageLimit(2);
      for (let i = 1; i <= 5; i++) {
        bucket.set(`aptrepo/pool/pkg_${i}.deb`, 'deb');
      }
      bucket.set('aptrepo/pool/subdir_a/nested.deb', 'deb');
      bucket.set('aptrepo/pool/subdir_b/nested.deb', 'deb');

      const res = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/pool/', {
          headers: { Accept: 'application/json' },
        }),
        env,
        ctx,
      );

      expect(res.status).toBe(200);
      const json = await res.json() as JsonObject;
      expect(json.files).toEqual([
        'subdir_a/',
        'subdir_b/',
        'pkg_1.deb',
        'pkg_2.deb',
        'pkg_3.deb',
        'pkg_4.deb',
        'pkg_5.deb',
      ]);
    });

    it('filters out zero-length folder marker objects (name === "")', async () => {
      const bucket = getMockBucket(env);
      bucket.set('aptrepo/dists/stable/', '');
      bucket.set('aptrepo/dists/stable/Release', 'release');

      const jsonRes = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/dists/stable/', {
          headers: { Accept: 'application/json' },
        }),
        env,
        ctx,
      );
      expect(jsonRes.status).toBe(200);
      const json = await jsonRes.json() as JsonObject;
      expect(json.files).toEqual(['Release']);
      expect(json.files).not.toContain('');

      const htmlRes = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/dists/stable/'),
        env,
        ctx,
      );
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).not.toContain('href=""');
      expect(html).toContain('href="Release"');
    });

    it('breaks on repeated R2 list cursor without looping redundantly or duplicating objects', async () => {
      const bucket = getMockBucket(env);
      const now = new Date();
      let calls = 0;
      const listSpy = vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
        calls++;
        if (!options?.cursor) {
          return {
            objects: [{ key: 'aptrepo/pool/a.deb', size: 10, uploaded: now }],
            truncated: true,
            cursor: 'stuck-cursor',
            delimitedPrefixes: [],
          };
        }
        // Buggy listing repeats the same cursor and overlaps an object
        return {
          objects: [
            { key: 'aptrepo/pool/a.deb', size: 10, uploaded: now },
            { key: 'aptrepo/pool/b.deb', size: 20, uploaded: now },
          ],
          truncated: true,
          cursor: 'stuck-cursor',
          delimitedPrefixes: [],
        };
      });

      const res = await worker.fetch(
        createMockRequest('https://repo.yams.dev/aptrepo/pool/', {
          headers: { Accept: 'application/json' },
        }),
        env,
        ctx,
      );

      expect(res.status).toBe(200);
      expect(calls).toBe(2);
      expect(listSpy).toHaveBeenCalledTimes(2);
      const json = (await res.json()) as JsonObject;
      expect(json.files).toEqual(['a.deb', 'b.deb']);
    });
  });
});
