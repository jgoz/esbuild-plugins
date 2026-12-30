import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execaNode } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { typecheckPlugin } from '../src';

async function* walk(dirPath: string): AsyncIterable<string> {
  for await (const d of await fs.promises.readdir(dirPath, { withFileTypes: true })) {
    const entry = path.join(dirPath, d.name);
    if (d.isDirectory()) yield* walk(entry);
    else if (d.isFile()) yield entry;
  }
}

function setup(relFixtureDirSrc: string) {
  const fixtureDirSrc = path.join(__dirname, relFixtureDirSrc);
  const fixtureDirOut = fs.mkdtempSync(path.join(__dirname, 'tmp-opt-'));

  async function copySrcFile(src: string, out: string) {
    await fs.promises.copyFile(path.join(fixtureDirSrc, src), path.join(fixtureDirOut, out));
  }

  async function init() {
    for await (const src of walk(fixtureDirSrc)) {
      const out = path.join(fixtureDirOut, path.relative(fixtureDirSrc, src));
      await fs.promises.mkdir(path.dirname(out), { recursive: true });
      await fs.promises.copyFile(src, out);
    }
  }

  async function cleanup() {
    await fs.promises.rm(fixtureDirOut, { recursive: true, force: true });
  }

  async function runInline(code: string, copyQueue: [string, string][] = []) {
    await Promise.all(copyQueue.map(([src, out]) => copySrcFile(src, out)));
    const scriptPath = path.join(fixtureDirOut, 'inline-test.js');
    await fs.promises.writeFile(scriptPath, code, 'utf8');
    const proc = execaNode(scriptPath, {
      all: true,
      encoding: 'utf8',
      reject: false,
      cwd: fixtureDirOut,
      env: { ...process.env, NO_COLOR: '1' },
    });
    const { exitCode, all = '' } = await proc;
    return { code: exitCode, output: all };
  }

  return { cleanup, init, runInline, dir: fixtureDirOut };
}

describe('blocking and onFinish options', () => {
  it('throws when blocking and watch are both enabled', () => {
    expect(() => typecheckPlugin({ blocking: true, watch: true })).toThrow(
      'The "blocking" option cannot be used with "watch" mode.',
    );
  });

  describe('compile mode', () => {
    const build = setup('fixture/compile');
    const libPath = path.resolve(__dirname, '../lib').replace(/\\/g, '/');

    beforeEach(async () => await build.init());
    afterEach(async () => await build.cleanup());

    it('waits for typecheck completion and async onFinish before build resolves', async () => {
      const script = `
        const esbuild = require('esbuild');
        const { typecheckPlugin } = require('${libPath}');
        async function main() {
          let finished = false;
          await esbuild.build({
            absWorkingDir: __dirname,
            entryPoints: ['./src/index.ts'],
            bundle: true,
            format: 'esm',
            outdir: './dist',
            platform: 'node',
            write: false,
            plugins: [typecheckPlugin({
              blocking: true,
              onFinish: async (result) => {
                await new Promise(r => setTimeout(r, 50));
                finished = true;
                console.log('ON_FINISH:' + JSON.stringify({ errorCount: result.errorCount, errors: result.errors.length, hasDuration: typeof result.duration === 'number' }));
              },
            })],
          });
          console.log('AFTER_BUILD:' + finished);
          process.exit(0);
        }
        main();
      `;
      const { code, output } = await build.runInline(script);
      expect(code).toBe(0);
      expect(output).toContain('ON_FINISH:{"errorCount":0,"errors":0,"hasDuration":true}');
      expect(output).toContain('AFTER_BUILD:true');
      expect(output.indexOf('ON_FINISH:')).toBeLessThan(output.indexOf('AFTER_BUILD:'));
    });

    it('fails esbuild.build with structured errors and avoids duplicate runner diagnostic logs', async () => {
      const script = `
        const esbuild = require('esbuild');
        const { typecheckPlugin } = require('${libPath}');
        async function main() {
          let captured;
          try {
            await esbuild.build({
              absWorkingDir: __dirname,
              entryPoints: ['./src/index.ts'],
              bundle: true,
              format: 'esm',
              outdir: './dist',
              platform: 'node',
              write: false,
              logLevel: 'silent',
              plugins: [typecheckPlugin({
                blocking: true,
                onFinish: (result) => { captured = result; },
              })],
            });
            process.exit(0);
          } catch (err) {
            console.log('BUILD_ERRORS:' + JSON.stringify(err.errors.map(e => ({ id: e.id, pluginName: e.pluginName, hasLocation: Boolean(e.location) }))));
            console.log('CALLBACK_COUNT:' + captured.errorCount);
            process.exit(1);
          }
        }
        main();
      `;
      const { code, output } = await build.runInline(script, [
        ['src/index-error.ts', 'src/index.ts'],
      ]);
      expect(code).toBe(1);
      expect(output).toContain(
        'BUILD_ERRORS:[{"id":"TS2304","pluginName":"esbuild-plugin-typecheck","hasLocation":true}]',
      );
      expect(output).toContain('CALLBACK_COUNT:1');
      // Diagnostic line must not be printed by the runner itself in blocking mode.
      expect(output).not.toContain('src/index.ts(13,25): error TS2304');
    });

    it('fails blocking build when onFinish rejects', async () => {
      const script = `
        const esbuild = require('esbuild');
        const { typecheckPlugin } = require('${libPath}');
        async function main() {
          try {
            await esbuild.build({
              absWorkingDir: __dirname,
              entryPoints: ['./src/index.ts'],
              bundle: true,
              format: 'esm',
              outdir: './dist',
              platform: 'node',
              write: false,
              logLevel: 'silent',
              plugins: [typecheckPlugin({
                blocking: true,
                onFinish: async () => { throw new Error('callback boom'); },
              })],
            });
            process.exit(0);
          } catch (err) {
            console.log('REJECTED:' + err.message);
            process.exit(1);
          }
        }
        main();
      `;
      const { code, output } = await build.runInline(script);
      expect(code).toBe(1);
      expect(output).toContain('callback boom');
    });

    it('invokes onFinish in non-blocking mode and handles rejection without unhandledRejection', async () => {
      const script = `
        const esbuild = require('esbuild');
        const { typecheckPlugin } = require('${libPath}');
        process.on('unhandledRejection', (err) => {
          console.log('UNHANDLED:' + err);
          process.exit(2);
        });
        async function main() {
          const ctx = await esbuild.context({
            absWorkingDir: __dirname,
            entryPoints: ['./src/index.ts'],
            bundle: true,
            format: 'esm',
            outdir: './dist',
            platform: 'node',
            write: false,
            plugins: [typecheckPlugin({
              onFinish: async (result) => {
                console.log('NON_BLOCKING_DONE:' + result.errorCount);
                throw new Error('non-blocking boom');
              },
            })],
          });
          await ctx.rebuild();
          await ctx.dispose();
        }
        main();
      `;
      const { code, output } = await build.runInline(script);
      expect(code).toBe(1);
      expect(output).toContain('NON_BLOCKING_DONE:0');
      expect(output).toContain('non-blocking boom');
      expect(output).not.toContain('UNHANDLED:');
    });
  });

  describe('build mode', () => {
    const build = setup('fixture/build');
    const libPath = path.resolve(__dirname, '../lib').replace(/\\/g, '/');

    beforeEach(async () => await build.init());
    afterEach(async () => await build.cleanup());

    it('fails blocking build on project-reference errors', async () => {
      const script = `
        const esbuild = require('esbuild');
        const { typecheckPlugin } = require('${libPath}');
        async function main() {
          try {
            await esbuild.build({
              absWorkingDir: __dirname + '/pkg-three',
              entryPoints: ['./three.ts'],
              bundle: true,
              format: 'esm',
              outdir: './dist',
              platform: 'node',
              write: false,
              logLevel: 'silent',
              plugins: [typecheckPlugin({ blocking: true })],
            });
            process.exit(0);
          } catch (err) {
            console.log('BUILD_MODE_ERRORS:' + err.errors.length);
            process.exit(1);
          }
        }
        main();
      `;
      const { code, output } = await build.runInline(script, [
        ['pkg-one/one-error.ts', 'pkg-one/one.ts'],
      ]);
      expect(code).toBe(1);
      expect(output).toContain('BUILD_MODE_ERRORS:1');
    });
  });

  describe('runner lifecycle', () => {
    it('resolves errorCount without file diagnostics when configFile does not exist', async () => {
      const { TypecheckRunner } = await import('../lib/typecheck-runner');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-runner-'));
      try {
        const runner = new TypecheckRunner({
          absWorkingDir: tmpDir,
          blocking: true,
          configFile: path.join(tmpDir, 'does-not-exist.json'),
        });
        const result = await runner.start();
        expect(result.errorCount).toBe(1);
        expect(result.errors).toEqual([]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('rejects pending promise if worker exits before completing', async () => {
      const { TypecheckRunner } = await import('../lib/typecheck-runner');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-runner-'));
      try {
        const runner = new TypecheckRunner({
          absWorkingDir: tmpDir,
          blocking: true,
          configFile: undefined,
        });
        await expect(runner.start()).rejects.toThrow(
          /Could not find a valid "tsconfig\.json"|exited/i,
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('settles all pending promises when start() calls overlap and worker fails', async () => {
      const { TypecheckRunner } = await import('../lib/typecheck-runner');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-runner-'));
      try {
        const runner = new TypecheckRunner({
          absWorkingDir: tmpDir,
          blocking: true,
          configFile: undefined,
        });
        const first = runner.start();
        const second = runner.start();
        const results = await Promise.allSettled([first, second]);
        expect(results[0].status).toBe('rejected');
        expect(results[1].status).toBe('rejected');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('does not emit unhandledRejection in non-blocking mode when worker fails', async () => {
      const script = `
        const esbuild = require('esbuild');
        const path = require('node:path');
        const { typecheckPlugin } = require('${path.resolve(__dirname, '../lib').replace(/\\/g, '/')}');
        process.on('unhandledRejection', (err) => {
          console.log('UNHANDLED:' + err);
          process.exit(2);
        });
        async function main() {
          await esbuild.build({
            absWorkingDir: __dirname,
            stdin: { contents: 'export const x = 1;', loader: 'ts', resolveDir: __dirname },
            bundle: true,
            write: false,
            plugins: [typecheckPlugin()],
          });
          await new Promise(r => setTimeout(r, 300));
        }
        main();
      `;
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-runner-nb-'));
      try {
        const scriptPath = path.join(tmpDir, 'nb.js');
        fs.writeFileSync(scriptPath, script, 'utf8');
        const { exitCode, all = '' } = await execaNode(scriptPath, {
          all: true,
          encoding: 'utf8',
          reject: false,
          cwd: tmpDir,
        });
        expect(exitCode).toBe(1);
        expect(all).not.toContain('UNHANDLED:');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
