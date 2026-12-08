'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { server, analyzeCppSource, parseMiRecord } = require('./server');

const HAS_PRLIMIT = process.platform !== 'win32' && process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');

function requestRaw(port, method, pathUrl, { body = null, rawBody = null, headers = {}, ip = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = rawBody !== null ? rawBody : body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (ip) reqHeaders['X-Forwarded-For'] = ip;
    if (payload !== null) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathUrl,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function requestJson(port, method, pathUrl, body = null, opts = {}) {
  const res = await requestRaw(port, method, pathUrl, { body, ...opts });
  let data;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    throw new Error(`Invalid JSON from ${method} ${pathUrl} (${res.status}): ${res.text.slice(0, 300)}`);
  }
  return { status: res.status, headers: res.headers, data };
}

function collectSse(port, runId, { onFrame } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buffer = '';
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: `/api/run/stream?runId=${encodeURIComponent(runId)}`,
      },
      (res) => {
        if (res.statusCode !== 200) {
          let errBody = '';
          res.on('data', (c) => (errBody += c));
          res.on('end', () => reject(new Error(`SSE failed (${res.statusCode}): ${errBody}`)));
          return;
        }
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const block of parts) {
            if (!block.trim()) continue;
            let event = 'message';
            let dataStr = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
            }
            let parsed = dataStr;
            try {
              parsed = JSON.parse(dataStr);
            } catch {
              // keep raw
            }
            const item = { event, data: parsed };
            events.push(item);
            if (onFrame) {
              Promise.resolve(onFrame(item, events)).catch(reject);
            }
          }
        });
        res.on('end', () => resolve(events));
      }
    );
    req.on('error', reject);
  });
}

async function run() {
  let passed = 0;
  async function testCase(id, title, fn) {
    await fn();
    passed++;
    console.log(`[PASS] ${id} ${title}`);
  }

  // ==================== GROUP 1: UNIT TESTS ====================
  await testCase('U-01', 'parseMiRecord escaped strings', async () => {
    const r = parseMiRecord('msg="line1\\nline2\\t\\"quoted\\"\\\\end"');
    assert.strictEqual(r.msg, 'line1\nline2\t"quoted"\\end');
  });

  await testCase('U-02', 'parseMiRecord nested tuples and lists', async () => {
    const r = parseMiRecord('done,stack=[frame={level="0",func="main",line="4"},frame={level="1",func="helper",line="1"}]');
    assert.ok(Array.isArray(r.stack));
    assert.strictEqual(r.stack.length, 2);
    assert.strictEqual(r.stack[0].frame.func, 'main');
    assert.strictEqual(r.stack[1].frame.level, '1');
  });

  await testCase('U-03', 'parseMiRecord empty and malformed inputs', async () => {
    assert.deepStrictEqual(parseMiRecord(''), {});
    assert.deepStrictEqual(parseMiRecord(',,,'), {});
    assert.strictEqual(typeof parseMiRecord('broken={a="1"'), 'object');
  });

  await testCase('U-04', 'analyzeCppSource ignores comments and string literals', async () => {
    const code = `
      // new int; malloc(10);
      /* delete p; new Node(); */
      int main() {
        const char* s = "new int; malloc(8);";
        int* q = nullptr;
        return 0;
      }
    `;
    const sa = analyzeCppSource(code);
    assert.strictEqual(sa.newCount, 0);
    assert.strictEqual(sa.deleteCount, 0);
    assert.strictEqual(sa.mallocCount, 0);
    assert.strictEqual(sa.freeCount, 0);
    assert.strictEqual(sa.uninitializedPointers.length, 0);
  });

  await testCase('U-05', 'analyzeCppSource detects new/delete and malloc/free mismatches', async () => {
    const code = `
      int main() {
        int* a = new int(1);
        int* b = new int[3];
        delete a;
        void* m = malloc(16);
        return 0;
      }
    `;
    const sa = analyzeCppSource(code);
    assert.strictEqual(sa.newCount, 2);
    assert.strictEqual(sa.deleteCount, 1);
    assert.strictEqual(sa.mallocCount, 1);
    assert.strictEqual(sa.freeCount, 0);
    assert.ok(sa.warnings.some((w) => w.includes('Potential heap leak')));
    assert.ok(sa.warnings.some((w) => w.includes('Potential C-heap leak')));
  });

  await testCase('U-06', 'analyzeCppSource flags uninitialized pointers and raw arrays', async () => {
    const code = `
      int main() {
        int* p;
        int* q = nullptr;
        int arr[10];
        return 0;
      }
    `;
    const sa = analyzeCppSource(code);
    assert.strictEqual(sa.uninitializedPointers.length, 1);
    assert.strictEqual(sa.uninitializedPointers[0].line, 3);
    assert.strictEqual(sa.rawArrays.length, 1);
    assert.strictEqual(sa.rawArrays[0].line, 5);
  });

  await testCase('U-07', 'analyzeCppSource tracks cyclomatic complexity and direct recursion', async () => {
    const code = `
      int factorial(int n) {
        if (n <= 1) return 1;
        for (int i = 0; i < n && i < 5; ++i) {}
        return n * factorial(n - 1);
      }
      int main() { return factorial(4); }
    `;
    const sa = analyzeCppSource(code);
    assert.strictEqual(sa.hasRecursion, true);
    assert.strictEqual(sa.cyclomaticComplexity, 4); // base 1 + if + for + &&
    assert.ok(sa.functions.includes('factorial'));
    assert.ok(sa.functions.includes('main'));
  });

  // Start test HTTP server
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // ==================== GROUP 2: STATIC, HTTP & SECURITY ====================
    await testCase('S-01', 'Static web assets served with MIME types and security headers', async () => {
      const checks = [
        ['/', 'text/html'],
        ['/styles.css', 'text/css'],
        ['/app.js', 'application/javascript'],
        ['/app.js?v=123', 'application/javascript'],
      ];
      for (const [p, expectedMime] of checks) {
        const res = await requestRaw(port, 'GET', p);
        assert.strictEqual(res.status, 200, `Expected 200 for ${p}`);
        assert.ok(res.headers['content-type'].includes(expectedMime), `Bad MIME for ${p}`);
        assert.strictEqual(res.headers['x-content-options'] || res.headers['x-content-type-options'], 'nosniff');
        assert.strictEqual(res.headers['x-frame-options'], 'DENY');
        assert.strictEqual(res.headers['referrer-policy'], 'no-referrer');
      }
    });

    await testCase('S-02', 'Blocks /AGENTS.md and unknown extensions with 404', async () => {
      const agentsRes = await requestRaw(port, 'GET', '/AGENTS.md');
      assert.strictEqual(agentsRes.status, 404);
      const missingRes = await requestRaw(port, 'GET', '/does-not-exist.js');
      assert.strictEqual(missingRes.status, 404);
    });

    await testCase('S-03', 'Blocks path traversal attempts', async () => {
      for (const badPath of ['/../server.js', '/../package.json', '/../../etc/passwd', '/..%2fserver.js']) {
        const res = await requestRaw(port, 'GET', badPath);
        assert.ok(res.status === 403 || res.status === 404, `Expected 403/404 for ${badPath}, got ${res.status}`);
      }
    });

    await testCase('S-04', 'Returns 405 for unsupported HTTP methods', async () => {
      const putRes = await requestRaw(port, 'PUT', '/api/health');
      assert.strictEqual(putRes.status, 405);
      const delRes = await requestRaw(port, 'DELETE', '/api/health');
      assert.strictEqual(delRes.status, 405);
    });

    await testCase('S-05', 'Rejects malformed JSON and oversized >512KB bodies cleanly', async () => {
      const badJson = await requestJson(port, 'POST', '/api/compile-run', null, {
        rawBody: '{not valid json',
        ip: '10.2.0.1',
      });
      assert.strictEqual(badJson.status, 500);
      assert.strictEqual(badJson.data.ok, false);

      const bigPayload = JSON.stringify({ code: 'x'.repeat(530 * 1024) });
      try {
        const bigRes = await requestRaw(port, 'POST', '/api/compile-run', {
          rawBody: bigPayload,
          ip: '10.2.0.1',
        });
        assert.ok(bigRes.status >= 400, `Expected 4xx/5xx for oversized body, got ${bigRes.status}`);
      } catch (err) {
        assert.ok(['ECONNRESET', 'EPIPE'].includes(err.code), `Unexpected error: ${err.message}`);
      }

      const healthAfter = await requestJson(port, 'GET', '/api/health');
      assert.strictEqual(healthAfter.status, 200);
      assert.strictEqual(healthAfter.data.status, 'ONLINE');
    });

    await testCase('S-06', 'Rejects empty and >128KB source code safely', async () => {
      const emptyRes = await requestJson(port, 'POST', '/api/compile-run', { code: '   \n  ' }, { ip: '10.2.0.2' });
      assert.strictEqual(emptyRes.status, 200);
      assert.strictEqual(emptyRes.data.ok, false);

      const tooBig = await requestJson(
        port,
        'POST',
        '/api/compile-run',
        { code: '//' + 'a'.repeat(129 * 1024) },
        { ip: '10.2.0.2' }
      );
      assert.strictEqual(tooBig.status, 200);
      assert.strictEqual(tooBig.data.ok, false);
    });

    await testCase('S-07', 'Sanitizes std and opt against flag/command injection', async () => {
      const res = await requestJson(
        port,
        'POST',
        '/api/compile-run',
        {
          code: '#include <iostream>\nint main(){ std::cout << "SAFE"; return 0; }',
          std: 'c++20;id',
          opt: '-O0;whoami',
        },
        { ip: '10.2.0.2' }
      );
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.stdout, 'SAFE');
    });

    await testCase('S-08', 'Isolates parent process environment across batch, interactive, and debug modes', async () => {
      process.env.CRT_SECRET_TEST = 'TOP_SECRET_VALUE_999';
      const envCode = `#include <iostream>
#include <cstdlib>
int main() {
    const char* v = std::getenv("CRT_SECRET_TEST");
    std::cout << (v ? v : "ISOLATED") << std::endl;
    return 0;
}`;
      try {
        const batch = await requestJson(port, 'POST', '/api/compile-run', { code: envCode }, { ip: '10.2.0.3' });
        assert.ok(batch.data.stdout.includes('ISOLATED'));

        const runStart = await requestJson(port, 'POST', '/api/run/start', { code: envCode }, { ip: '10.2.0.3' });
        assert.strictEqual(runStart.data.ok, true);
        const sse = await collectSse(port, runStart.data.runId);
        const out = sse.filter((e) => e.event === 'stdout').map((e) => e.data.text).join('');
        assert.ok(out.includes('ISOLATED'));

        const dbgStart = await requestJson(port, 'POST', '/api/debug/start', { code: envCode }, { ip: '10.2.0.3' });
        assert.strictEqual(dbgStart.data.ok, true);
        const dbgCont = await requestJson(port, 'POST', '/api/debug/action', {
          sessionId: dbgStart.data.state.sessionId,
          action: 'continue',
        });
        assert.ok(dbgCont.data.state.stdout.includes('ISOLATED'));
      } finally {
        delete process.env.CRT_SECRET_TEST;
      }
    });

    if (HAS_PRLIMIT) {
      await testCase('S-09', 'Linux prlimit kills or fails allocations exceeding 256MB AS cap', async () => {
        const memHog = `#include <vector>
#include <iostream>
int main() {
    std::vector<char> v(300UL * 1024 * 1024, 1);
    std::cout << v.size() << std::endl;
    return 0;
}`;
        const res = await requestJson(port, 'POST', '/api/compile-run', { code: memHog }, { ip: '10.2.0.4' });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.data.ok, false);
      });
    } else {
      console.log('[SKIP] S-09 prlimit not available on this platform');
    }

    await testCase('S-10', 'Rate limit enforces max 25 compile/debug requests per minute per IP', async () => {
      const rateIp = '10.99.0.1';
      for (let i = 0; i < 25; i++) {
        const res = await requestJson(port, 'POST', '/api/compile-run', { code: '' }, { ip: rateIp });
        assert.strictEqual(res.status, 200, `Request #${i + 1} should not be rate limited`);
      }
      const blocked = await requestJson(port, 'POST', '/api/compile-run', { code: '' }, { ip: rateIp });
      assert.strictEqual(blocked.status, 429);
      assert.strictEqual(blocked.data.ok, false);
    });

    await testCase('S-11', 'Concurrency cap enforces MAX_CONCURRENT_JOBS = 8 and frees slots on stop', async () => {
      const blockingCode = `#include <iostream>
int main() {
    int x = 0;
    std::cin >> x;
    return 0;
}`;
      const runIds = [];
      try {
        for (let i = 0; i < 8; i++) {
          const r = await requestJson(port, 'POST', '/api/run/start', { code: blockingCode }, { ip: '10.98.0.1' });
          assert.strictEqual(r.status, 200, `Expected slot #${i + 1} to open`);
          assert.strictEqual(r.data.ok, true);
          runIds.push(r.data.runId);
        }
        const ninth = await requestJson(port, 'POST', '/api/run/start', { code: blockingCode }, { ip: '10.98.0.1' });
        assert.strictEqual(ninth.status, 429);
        assert.strictEqual(ninth.data.ok, false);
      } finally {
        await Promise.all(runIds.map((runId) => requestJson(port, 'POST', '/api/run/stop', { runId })));
        await Promise.all(runIds.map((runId) => collectSse(port, runId).catch(() => {})));
      }

      const afterFree = await requestJson(
        port,
        'POST',
        '/api/compile-run',
        { code: 'int main(){ return 0; }' },
        { ip: '10.98.0.1' }
      );
      assert.strictEqual(afterFree.status, 200);
      assert.strictEqual(afterFree.data.ok, true);
    });

    // ==================== GROUP 3: HEALTH, COMPILE & BATCH RUN ====================
    await testCase('C-01', '/api/health returns toolchain versions and no-store cache header', async () => {
      const h = await requestJson(port, 'GET', '/api/health');
      assert.strictEqual(h.status, 200);
      assert.strictEqual(h.headers['cache-control'], 'no-store');
      assert.strictEqual(h.data.status, 'ONLINE');
      assert.ok(h.data.tools.gpp && h.data.tools.gpp !== 'MISSING');
      assert.ok(h.data.tools.gdb && h.data.tools.gdb !== 'MISSING');
      assert.ok(h.data.tools.objdump && h.data.tools.objdump !== 'MISSING');
      assert.ok(h.data.ramTotalMb > 0);
    });

    await testCase('C-02', 'Compiles and runs across C++17, C++20, and C++23', async () => {
      const code = `#include <iostream>
int main() { std::cout << __cplusplus << "\\n"; return 0; }`;
      for (const std of ['c++17', 'c++20', 'c++23']) {
        const res = await requestJson(port, 'POST', '/api/compile-run', { code, std }, { ip: '10.3.0.1' });
        assert.strictEqual(res.data.ok, true, `Failed on ${std}: ${res.data.compileStderr}`);
      }
    });

    await testCase('C-03', 'Parses compile syntax errors into structured diagnostics', async () => {
      const badCode = `int main() {\n    int x = 5\n    return x;\n}`;
      const res = await requestJson(port, 'POST', '/api/compile-run', { code: badCode }, { ip: '10.3.0.1' });
      assert.strictEqual(res.data.ok, false);
      assert.strictEqual(res.data.phase, 'compile');
      assert.ok(res.data.diagnostics.some((d) => d.severity === 'error' && d.line >= 2 && d.column > 0));
    });

    await testCase('C-04', 'Captures -Wall -Wextra compiler warnings on valid builds', async () => {
      const warnCode = `int main() {\n    int unusedVar = 123;\n    return 0;\n}`;
      const res = await requestJson(port, 'POST', '/api/compile-run', { code: warnCode }, { ip: '10.3.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.ok(res.data.diagnostics.some((d) => d.severity === 'warning'));
    });

    await testCase('C-05', 'Parses quoted CLI argv and enforces max 20 argument limit', async () => {
      const argvCode = `#include <iostream>
int main(int argc, char** argv) {
    std::cout << "ARGC=" << argc;
    for (int i = 1; i < argc; ++i) std::cout << "|" << argv[i];
    return 0;
}`;
      const r1 = await requestJson(
        port,
        'POST',
        '/api/compile-run',
        { code: argvCode, args: 'alpha "hello world" \'x y\' "a\\"b"' },
        { ip: '10.3.0.1' }
      );
      assert.strictEqual(r1.data.ok, true);
      assert.strictEqual(r1.data.stdout, 'ARGC=5|alpha|hello world|x y|a"b');

      const twentyFive = Array.from({ length: 25 }, (_, i) => `p${i}`).join(' ');
      const r2 = await requestJson(port, 'POST', '/api/compile-run', { code: argvCode, args: twentyFive }, { ip: '10.3.0.1' });
      assert.ok(r2.data.stdout.startsWith('ARGC=21|'));
    });

    await testCase('C-06', 'Reports non-zero exit codes and SIGSEGV crashes', async () => {
      const nz = await requestJson(port, 'POST', '/api/compile-run', { code: 'int main(){ return 7; }' }, { ip: '10.3.0.1' });
      assert.strictEqual(nz.data.ok, false);
      assert.strictEqual(nz.data.exitCode, 7);

      const crash = await requestJson(
        port,
        'POST',
        '/api/compile-run',
        { code: 'int main(){ volatile int* p = nullptr; *p = 1; return 0; }' },
        { ip: '10.3.0.1' }
      );
      assert.strictEqual(crash.data.ok, false);
      assert.strictEqual(crash.data.signal, 'SIGSEGV');
    });

    await testCase('C-07', 'Enforces 5s timeout on infinite loop in batch compile-run', async () => {
      const inf = await requestJson(port, 'POST', '/api/compile-run', { code: 'int main(){ while(true){} }' }, { ip: '10.3.0.1' });
      assert.strictEqual(inf.data.ok, false);
      assert.strictEqual(inf.data.timedOut, true);
    });

    await testCase('C-08', 'Caps huge stdout output without OOM', async () => {
      const floodCode = `#include <iostream>
#include <string>
int main() {
    std::string chunk(100, 'A');
    for (int i = 0; i < 4000; ++i) std::cout << chunk;
    return 0;
}`;
      const res = await requestJson(port, 'POST', '/api/compile-run', { code: floodCode }, { ip: '10.3.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.ok(res.data.stdout.length >= 65536 && res.data.stdout.length <= 131072, `Got length ${res.data.stdout.length}`);
    });

    await testCase('C-09', 'Extracts objdump disassembly (filtering runtime stubs) and ELF section sizes', async () => {
      const code = `int addTwo(int x, int y) { return x + y; }\nint main() { return addTwo(2, 3) - 5; }`;
      const res = await requestJson(port, 'POST', '/api/compile-run', { code }, { ip: '10.3.0.2' });
      assert.strictEqual(res.data.ok, true);
      const s = res.data.sections;
      assert.ok(s.text > 0);
      assert.strictEqual(s.total, s.text + s.data + s.rodata + s.bss);
      assert.ok(res.data.disassembly.some((b) => b.name === 'main'));
      assert.ok(res.data.disassembly.some((b) => b.name.includes('addTwo')));
      assert.ok(!res.data.disassembly.some((b) => b.name.startsWith('__')));
    });

    await testCase('C-10', 'Cleans up temporary job directories after compile failure and batch run', async () => {
      const jobsRoot = path.join(os.tmpdir(), 'crt_cpp_jobs');
      const before = fs.readdirSync(jobsRoot).length;
      await requestJson(port, 'POST', '/api/compile-run', { code: 'broken syntax;' }, { ip: '10.3.0.2' });
      await requestJson(port, 'POST', '/api/compile-run', { code: 'int main(){ return 0; }' }, { ip: '10.3.0.2' });
      const after = fs.readdirSync(jobsRoot).length;
      assert.strictEqual(after, before);
    });

    // ==================== GROUP 4: INTERACTIVE SSE RUNNER ====================
    await testCase('R-01', 'Unbuffered crt_unbuf.h flushes prompt without newline before stdin arrives', async () => {
      const code = `#include <iostream>
int main() {
    int v = 0;
    std::cout << "ENTER_VAL:";
    std::cin >> v;
    std::cout << "GOT=" << v;
    return 0;
}`;
      const start = await requestJson(port, 'POST', '/api/run/start', { code }, { ip: '10.4.0.1' });
      assert.strictEqual(start.data.ok, true);
      let replied = false;
      const events = await collectSse(port, start.data.runId, {
        onFrame: async (item) => {
          if (!replied && item.event === 'stdout' && item.data.text.includes('ENTER_VAL:')) {
            replied = true;
            await requestJson(port, 'POST', '/api/run/input', { runId: start.data.runId, input: '77' });
          }
        },
      });
      assert.strictEqual(replied, true);
      const out = events.filter((e) => e.event === 'stdout').map((e) => e.data.text).join('');
      assert.ok(out.includes('GOT=77'));
      assert.strictEqual(events.find((e) => e.event === 'exit').data.exitCode, 0);
    });

    await testCase('R-02', 'Multi-turn interactive cin conversation', async () => {
      const code = `#include <iostream>
int main() {
    int a = 0, b = 0;
    std::cout << "STEP1:";
    std::cin >> a;
    std::cout << "STEP2:";
    std::cin >> b;
    std::cout << "MUL=" << (a * b);
    return 0;
}`;
      const start = await requestJson(port, 'POST', '/api/run/start', { code }, { ip: '10.4.0.1' });
      let step = 0;
      const events = await collectSse(port, start.data.runId, {
        onFrame: async (_, all) => {
          const acc = all.filter((e) => e.event === 'stdout').map((e) => e.data.text).join('');
          if (step === 0 && acc.includes('STEP1:')) {
            step = 1;
            await requestJson(port, 'POST', '/api/run/input', { runId: start.data.runId, input: '6' });
          } else if (step === 1 && acc.includes('STEP2:')) {
            step = 2;
            await requestJson(port, 'POST', '/api/run/input', { runId: start.data.runId, input: '7' });
          }
        },
      });
      const out = events.filter((e) => e.event === 'stdout').map((e) => e.data.text).join('');
      assert.ok(out.includes('MUL=42'));
    });

    await testCase('R-03', 'Pre-filled stdin + delayed SSE stream receives replayed buffer', async () => {
      const code = `#include <iostream>
int main() {
    int n = 0;
    std::cin >> n;
    std::cout << "BUFFERED=" << n + 1;
    return 0;
}`;
      const start = await requestJson(port, 'POST', '/api/run/start', { code, stdin: '41' }, { ip: '10.4.0.1' });
      await new Promise((r) => setTimeout(r, 250));
      const events = await collectSse(port, start.data.runId);
      const out = events.filter((e) => e.event === 'stdout').map((e) => e.data.text).join('');
      assert.ok(out.includes('BUFFERED=42'));
      assert.strictEqual(events.find((e) => e.event === 'exit').data.exitCode, 0);
    });

    await testCase('R-04', 'Emits separate stdout and stderr SSE events', async () => {
      const code = `#include <iostream>
int main() {
    std::cout << "OUT_MSG\\n";
    std::cerr << "ERR_MSG\\n";
    return 0;
}`;
      const start = await requestJson(port, 'POST', '/api/run/start', { code }, { ip: '10.4.0.1' });
      const events = await collectSse(port, start.data.runId);
      assert.ok(events.some((e) => e.event === 'stdout' && e.data.text.includes('OUT_MSG')));
      assert.ok(events.some((e) => e.event === 'stderr' && e.data.text.includes('ERR_MSG')));
    });

    await testCase('R-05', 'Handles EOF signal to terminate cin loop cleanly', async () => {
      const code = `#include <iostream>
int main() {
    int x = 0, sum = 0;
    while (std::cin >> x) sum += x;
    std::cout << "TOTAL=" << sum;
    return 0;
}`;
      const start = await requestJson(port, 'POST', '/api/run/start', { code }, { ip: '10.4.0.1' });
      await requestJson(port, 'POST', '/api/run/input', { runId: start.data.runId, input: '10 20 30' });
      await requestJson(port, 'POST', '/api/run/input', { runId: start.data.runId, eof: true });
      const events = await collectSse(port, start.data.runId);
      const out = events.filter((e) => e.event === 'stdout').map((e) => e.data.text).join('');
      assert.ok(out.includes('TOTAL=60'));
      assert.strictEqual(events.find((e) => e.event === 'exit').data.exitCode, 0);
    });

    await testCase('R-06', '/api/run/stop kills blocking process and closes SSE', async () => {
      const code = `#include <iostream>
int main() { int x; std::cin >> x; return 0; }`;
      const start = await requestJson(port, 'POST', '/api/run/start', { code }, { ip: '10.4.0.1' });
      const ssePromise = collectSse(port, start.data.runId);
      await new Promise((r) => setTimeout(r, 120));
      const stopRes = await requestJson(port, 'POST', '/api/run/stop', { runId: start.data.runId });
      assert.strictEqual(stopRes.data.ok, true);
      const events = await ssePromise;
      const exitEvt = events.find((e) => e.event === 'exit');
      assert.ok(exitEvt && exitEvt.data.signal === 'SIGKILL');
    });

    await testCase('R-07', 'Returns 404 for unknown runId on stream and input', async () => {
      const s = await requestRaw(port, 'GET', '/api/run/stream?runId=deadbeef00');
      assert.strictEqual(s.status, 404);
      const inp = await requestJson(port, 'POST', '/api/run/input', { runId: 'deadbeef00', input: '1' });
      assert.strictEqual(inp.status, 404);
    });

    // ==================== GROUP 5: LIVE GDB DEBUGGER ====================
    await testCase('D-01', 'Prologue K&R style lands on first executable statement in main', async () => {
      const code = `#include <iostream>\nint main() {\n    int a = 42;\n    return 0;\n}`;
      const res = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.state.currentLine, 3);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: res.data.state.sessionId, action: 'stop' });
    });

    await testCase('D-02', 'Prologue Allman brace style skips both signature and { line', async () => {
      const code = `int main()\n{\n    int a = 42;\n    return 0;\n}`;
      const res = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.state.currentLine, 3);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: res.data.state.sessionId, action: 'stop' });
    });

    await testCase('D-03', 'Prologue with argc/argv and trailing comment reads CLI args', async () => {
      const code = `int main(int argc, char** argv) { // entry\n    int n = argc;\n    return n - n;\n}`;
      const res = await requestJson(port, 'POST', '/api/debug/start', { code, args: 'one two' }, { ip: '10.5.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.state.currentLine, 2);
      const nextRes = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: res.data.state.sessionId,
        action: 'next',
      });
      const vN = nextRes.data.state.variables.find((v) => v.name === 'n');
      assert.strictEqual(vN.value, '3');
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: res.data.state.sessionId, action: 'stop' });
    });

    await testCase('D-04', 'Single-line main does not over-skip', async () => {
      const code = `int main() { int a = 42; return a - 42; }`;
      const res = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.state.currentLine, 1);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: res.data.state.sessionId, action: 'stop' });
    });

    await testCase('D-05', 'Empty main does not hang or crash debugger init', async () => {
      const code = `int main() {\n}`;
      const res = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.state.currentLine, 2);
      const cont = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: res.data.state.sessionId,
        action: 'continue',
      });
      assert.strictEqual(cont.data.state.status, 'exited');
    });

    await testCase('D-06', 'Explicit user breakpoint on main header line is respected', async () => {
      const code = `int main() {\n    int arr[4] = {1, 2, 3, 4};\n    return arr[0] - 1;\n}`;
      const rNoBp = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      assert.strictEqual(rNoBp.data.ok, true);
      assert.strictEqual(rNoBp.data.state.currentLine, 2);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: rNoBp.data.state.sessionId, action: 'stop' });

      const rWithBp = await requestJson(port, 'POST', '/api/debug/start', { code, breakpoints: [1] }, { ip: '10.5.0.1' });
      assert.strictEqual(rWithBp.data.ok, true);
      assert.ok([1, 2].includes(rWithBp.data.state.currentLine), `Unexpected line: ${rWithBp.data.state.currentLine}`);
      assert.deepStrictEqual(rWithBp.data.state.breakpoints, [1]);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: rWithBp.data.state.sessionId, action: 'stop' });
    });

    await testCase('D-07', 'Dynamic breakpoints, continue, and auto-cleanup on exit', async () => {
      const code = `int main() {\n    int a = 1;\n    int b = 2;\n    int c = 3;\n    int d = a + b + c;\n    return d - 6;\n}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code, breakpoints: [4] }, { ip: '10.5.0.1' });
      const sid = s0.data.state.sessionId;
      assert.strictEqual(s0.data.state.currentLine, 2);

      const c1 = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'continue' });
      assert.strictEqual(c1.data.state.currentLine, 4);

      const bpRes = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: sid,
        action: 'breakpoints',
        breakpoints: [6],
      });
      assert.strictEqual(bpRes.data.breakpoints.length, 1);

      const c2 = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'continue' });
      assert.strictEqual(c2.data.state.currentLine, 6);

      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'breakpoints', breakpoints: [] });
      const c3 = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'continue' });
      assert.strictEqual(c3.data.state.status, 'exited');

      const afterExit = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' });
      assert.strictEqual(afterExit.status, 404);
    });

    await testCase('D-08', 'Step into helper, STL frame filtering, and finish back to main', async () => {
      const code = `#include <iostream>
int square(int x) {
    int y = x * x;
    std::cout << y << std::endl;
    return y;
}
int main() {
    int r = square(5);
    return r - 25;
}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      const sid = s0.data.state.sessionId;
      assert.strictEqual(s0.data.state.currentLine, 8);

      const sIn = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'step' });
      assert.strictEqual(sIn.data.state.currentFunc, 'square');
      assert.ok(sIn.data.state.callStack.length >= 2);

      // Step over std::cout line without getting stuck inside libstdc++ internals
      const sNext1 = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' });
      const sNext2 = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' });
      assert.strictEqual(sNext2.data.state.currentFunc, 'square');
      assert.ok(sNext2.data.state.stdout.includes('25'));

      const sOut = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'finish' });
      assert.strictEqual(sOut.data.state.currentFunc, 'main');

      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'stop' });
    });

    await testCase('D-09', 'Tracks variable mutation (changed), stack pointer targets, and nullptr', async () => {
      const code = `int main() {\n    int x = 10;\n    int* p = &x;\n    int* q = nullptr;\n    x = 99;\n    return 0;\n}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.1' });
      const sid = s0.data.state.sessionId;
      let st;
      for (let i = 0; i < 4; i++) {
        st = (await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' })).data.state;
      }
      const vx = st.variables.find((v) => v.name === 'x');
      const vp = st.variables.find((v) => v.name === 'p');
      const vq = st.variables.find((v) => v.name === 'q');
      assert.strictEqual(vx.value, '99');
      assert.strictEqual(vx.changed, true);
      assert.strictEqual(vp.pointsToVar, 'x');
      assert.strictEqual(vp.derefValue, '99');
      assert.strictEqual(vq.isNull, true);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'stop' });
    });

    await testCase('D-10', 'Heap graph builds linked list, handles cycles, and caps at 10 nodes', async () => {
      const listCode = `struct Node { int val; Node* next; };
int main() {
    Node* n3 = new Node{30, nullptr};
    Node* n2 = new Node{20, n3};
    Node* n1 = new Node{10, n2};
    n3->next = n1; // cycle test
    return 0;
}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code: listCode }, { ip: '10.5.0.2' });
      const sid1 = s0.data.state.sessionId;
      let st1;
      for (let i = 0; i < 4; i++) {
        st1 = (await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid1, action: 'next' })).data.state;
      }
      assert.strictEqual(st1.heapNodes.length, 3);
      assert.ok(st1.heapNodes.every((hn) => hn.links && hn.links.length === 1));
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid1, action: 'stop' });

      const longCode = `struct Node { int val; Node* next; };
int main() {
    Node* head = nullptr;
    for (int i = 0; i < 12; ++i) {
        head = new Node{i, head};
    }
    return 0;
}`;
      const s1 = await requestJson(port, 'POST', '/api/debug/start', { code: longCode, breakpoints: [7] }, { ip: '10.5.0.2' });
      const sid2 = s1.data.state.sessionId;
      const st2 = (await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid2, action: 'continue' })).data.state;
      assert.strictEqual(st2.heapNodes.length, 10);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid2, action: 'stop' });
    });

    await testCase('D-11', 'Extracts stack struct memberLinks pointers', async () => {
      const code = `struct Node { int val; Node* next; };
int main() {
    Node n2{200, nullptr};
    Node n1{100, &n2};
    return n1.val - 100;
}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.2' });
      const sid = s0.data.state.sessionId;
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' });
      const s2 = (await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' })).data.state;
      const vn1 = s2.variables.find((v) => v.name === 'n1');
      assert.ok(vn1 && Array.isArray(vn1.memberLinks));
      assert.strictEqual(vn1.memberLinks[0].pointsToVar, 'n2');
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'stop' });
    });

    await testCase('D-12', 'Validates eval, watches (max 12), and memory dump clamping (16..256B)', async () => {
      const code = `int main() {\n    int a = 42;\n    return a - 42;\n}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code }, { ip: '10.5.0.2' });
      const sid = s0.data.state.sessionId;
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' });

      const evOk = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'eval', expression: 'a * 2' });
      assert.strictEqual(evOk.data.eval.ok, true);
      assert.strictEqual(evOk.data.eval.value, '84');

      const evBad = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'eval', expression: 'nonExistentVar' });
      assert.strictEqual(evBad.data.eval.ok, false);

      const evLong = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: sid,
        action: 'eval',
        expression: 'a' + '+1'.repeat(120),
      });
      assert.strictEqual(evLong.data.eval.ok, false);

      const manyWatches = Array.from({ length: 15 }, (_, i) => `a + ${i}`);
      const wRes = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: sid,
        action: 'watches',
        watches: manyWatches,
      });
      assert.strictEqual(wRes.data.watches.length, 12);

      const mMin = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: sid,
        action: 'memory',
        address: '&a',
        length: 4,
      });
      assert.strictEqual(mMin.data.memoryDump.ok, true);
      assert.strictEqual(mMin.data.memoryDump.rows.length, 1); // 16 bytes = 1 row
      assert.strictEqual(mMin.data.memoryDump.rows[0].bytes[0], '2A');

      const mMax = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: sid,
        action: 'memory',
        address: '&a',
        length: 999,
      });
      assert.strictEqual(mMax.data.memoryDump.ok, true);
      assert.strictEqual(mMax.data.memoryDump.rows.length, 16); // 256 bytes = 16 rows

      const mBad = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: sid,
        action: 'memory',
        address: '0x0',
        length: 16,
      });
      assert.strictEqual(mBad.data.memoryDump.ok, false);

      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'stop' });
    });

    await testCase('D-13', 'Captures SIGSEGV crash line and auto-kills timed out step', async () => {
      const crashCode = `int main() {\n    int* ptr = nullptr;\n    int v = *ptr;\n    return v;\n}`;
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code: crashCode }, { ip: '10.5.0.3' });
      const cRes = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: s0.data.state.sessionId,
        action: 'continue',
      });
      assert.strictEqual(cRes.data.state.status, 'crashed');
      assert.strictEqual(cRes.data.state.signalName, 'SIGSEGV');
      assert.strictEqual(cRes.data.state.currentLine, 3);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: s0.data.state.sessionId, action: 'stop' });

      const loopCode = `int main() {\n    while (true) {}\n    return 0;\n}`;
      const s1 = await requestJson(port, 'POST', '/api/debug/start', { code: loopCode }, { ip: '10.5.0.3' });
      const tRes = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: s1.data.state.sessionId,
        action: 'continue',
      });
      assert.strictEqual(tRes.data.state.status, 'timeout');
      const afterTimeout = await requestJson(port, 'POST', '/api/debug/action', {
        sessionId: s1.data.state.sessionId,
        action: 'next',
      });
      assert.strictEqual(afterTimeout.status, 404);
    });

    await testCase('D-14', 'Handles unknown debug action (400) and stopped session (404)', async () => {
      const s0 = await requestJson(port, 'POST', '/api/debug/start', { code: 'int main(){ return 0; }' }, { ip: '10.5.0.3' });
      const sid = s0.data.state.sessionId;
      const badAct = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'bogus' });
      assert.strictEqual(badAct.status, 400);
      await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'stop' });
      const gone = await requestJson(port, 'POST', '/api/debug/action', { sessionId: sid, action: 'next' });
      assert.strictEqual(gone.status, 404);
    });

    await testCase('D-15', 'Smoke tests all 5 frontend preset programs in GDB debug mode', async () => {
      const presets = [
        `#include <iostream>\nstruct Node { int val; Node* next; };\nvoid boostValue(int* ptr, int delta) { *ptr = *ptr + delta; }\nint main() { int score = 42; int* p = &score; int arr[3] = {10, 20, 30}; Node n2{200, nullptr}; Node n1{100, &n2}; Node* np = &n1; boostValue(p, 8); arr[1] = *p + np->next->val; return 0; }`,
        `#include <iostream>\nstruct Node { int val; Node* next; };\nint main() { Node* head = new Node{11, nullptr}; Node* second = new Node{22, nullptr}; head->next = second; delete second; delete head; return 0; }`,
        `#include <iostream>\nint factorial(int n) { if (n <= 1) return 1; return n * factorial(n - 1); }\nint main() { int n = 4; std::cin >> n; return factorial(n) - factorial(n); }`,
        `int main() { int data[5] = {38, 12, 47, 5, 29}; for (int i=0;i<4;++i) for(int j=0;j<4-i;++j) if(data[j]>data[j+1]){int t=data[j];data[j]=data[j+1];data[j+1]=t;} return 0; }`,
        `#include <iostream>\nint main() { int x = 77; int* safePtr = &x; int* ptr = nullptr; std::cout << *safePtr << "\\n"; int crash = *ptr; return crash; }`,
      ];
      for (let i = 0; i < presets.length; i++) {
        const s = await requestJson(port, 'POST', '/api/debug/start', { code: presets[i], stdin: '3' }, { ip: '10.5.0.4' });
        assert.strictEqual(s.data.ok, true, `Preset #${i + 1} failed to start`);
        assert.ok(s.data.state.currentLine >= 1);
        await requestJson(port, 'POST', '/api/debug/action', { sessionId: s.data.state.sessionId, action: 'stop' });
      }
    });

    // ==================== GROUP 6: TIME-TRAVEL TRACE ====================
    await testCase('T-01', 'Records complete time-travel trace from first line to exit', async () => {
      const code = `#include <iostream>
int main() {
    int a = 3;
    int b = 4;
    std::cout << "SUM=" << (a + b) << std::endl;
    return 0;
}`;
      const res = await requestJson(port, 'POST', '/api/debug/trace', { code, maxSteps: 25 }, { ip: '10.6.0.1' });
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.steps[0].currentLine, 3);
      assert.strictEqual(res.data.truncated, false);
      const last = res.data.steps[res.data.steps.length - 1];
      assert.strictEqual(last.status, 'exited');
      assert.ok(last.stdout.includes('SUM=7'));
    });

    await testCase('T-02', 'Truncates trace at maxSteps and clamps min maxSteps to 5', async () => {
      const code = `int main() {\n    int s = 0;\n    for (int i = 0; i < 20; ++i) {\n        s += i;\n    }\n    return 0;\n}`;
      const r10 = await requestJson(port, 'POST', '/api/debug/trace', { code, maxSteps: 10 }, { ip: '10.6.0.1' });
      assert.strictEqual(r10.data.ok, true);
      assert.strictEqual(r10.data.steps.length, 11);
      assert.strictEqual(r10.data.truncated, true);

      const rMin = await requestJson(port, 'POST', '/api/debug/trace', { code, maxSteps: 1 }, { ip: '10.6.0.1' });
      assert.strictEqual(rMin.data.ok, true);
      assert.strictEqual(rMin.data.steps.length, 6); // clamped min 5 + initial step
    });

    await testCase('T-03', 'Stops trace cleanly on runtime SIGSEGV crash', async () => {
      const code = `int main() {\n    int* p = nullptr;\n    int x = *p;\n    return x;\n}`;
      const res = await requestJson(port, 'POST', '/api/debug/trace', { code, maxSteps: 20 }, { ip: '10.6.0.1' });
      assert.strictEqual(res.data.ok, true);
      const last = res.data.steps[res.data.steps.length - 1];
      assert.strictEqual(last.status, 'crashed');
      assert.strictEqual(last.signalName, 'SIGSEGV');
    });

    await testCase('T-04', 'Returns compile diagnostics when trace source fails to compile', async () => {
      const res = await requestJson(port, 'POST', '/api/debug/trace', { code: 'int main() { bad }' }, { ip: '10.6.0.1' });
      assert.strictEqual(res.data.ok, false);
      assert.strictEqual(res.data.phase, 'compile');
      assert.ok(res.data.diagnostics.length > 0);
    });

    console.log(`\nALL COMPREHENSIVE TESTS PASSED (${passed} test cases)!`);
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('COMPREHENSIVE TEST FAILED:', err);
  process.exit(1);
});
