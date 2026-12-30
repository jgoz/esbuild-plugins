import path from 'node:path';
import { Worker } from 'node:worker_threads';

import type { notify as lrNotify } from '@jgoz/esbuild-plugin-livereload';
import type { Message } from 'esbuild';
import pc from 'picocolors';

import type { Logger, TypecheckPluginOptions, TypecheckResult } from './types';
import type { TypescriptWorkerOptions, WorkerMessage } from './typescript-worker';

const SUCCESS = process.platform === 'win32' ? '√' : '✔';
const WARNING = process.platform === 'win32' ? '‼' : '⚠';
const ERROR = process.platform === 'win32' ? '×' : '✖';
const INFO = process.platform === 'win32' ? 'i' : 'ℹ';

const DEFAULT_LOGGER: Logger = {
  info(message) {
    console.info(pc.bold(INFO) + '  ' + message);
  },
  warn(message) {
    console.warn(pc.bold(pc.yellow(WARNING)) + '  ' + message);
  },
  error(message) {
    console.error(pc.bold(pc.red(ERROR)) + '  ' + message);
  },
  success(message) {
    console.info(pc.bold(SUCCESS) + '  ' + pc.green(message));
  },
};

const BUILD_MSG: WorkerMessage = { type: 'build' };

let notify: typeof lrNotify = () => {};
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  notify = require('@jgoz/esbuild-plugin-livereload').notify;
} catch {}

interface PendingRun {
  promise: Promise<TypecheckResult>;
  resolve: (result: TypecheckResult) => void;
  reject: (err: unknown) => void;
}

export interface TypecheckRunnerOptions extends TypecheckPluginOptions {
  absWorkingDir: string;
}

export class TypecheckRunner {
  configPath: string;
  logger: Logger;
  worker: Worker;
  private pendingRuns: PendingRun[] = [];

  constructor({
    absWorkingDir: basedir,
    blocking = false,
    logger = DEFAULT_LOGGER,
    omitStartLog,
    onFinish,
    watch,
    ...options
  }: TypecheckRunnerOptions) {
    const inputConfigFile = options.configFile;
    const configFile = inputConfigFile
      ? path.isAbsolute(inputConfigFile)
        ? inputConfigFile
        : path.resolve(basedir, inputConfigFile)
      : undefined;

    const workerData: TypescriptWorkerOptions = {
      ...options,
      basedir,
      configFile,
      watch: !!watch,
    };

    this.configPath = configFile ?? basedir;
    this.logger = logger;
    this.worker = new Worker(path.resolve(__dirname, './typescript-worker.js'), { workerData });

    let errors: Message[] = [];
    let warnings: Message[] = [];
    let isBuilding: boolean | undefined;
    let isWatching: boolean | undefined;

    this.worker.on('message', (msg: WorkerMessage) => {
      switch (msg.type) {
        case 'start': {
          errors = [];
          warnings = [];
          isBuilding ??= msg.build;
          isWatching ??= msg.watch;
          if (!omitStartLog) logStarted(logger, { build: isBuilding, watch: isWatching });
          break;
        }
        case 'summary':
        case 'diagnostic': {
          errors.push(...msg.diagnostics.filter(d => d.type === 'error').map(d => d.message));
          warnings.push(...msg.diagnostics.filter(d => d.type === 'warning').map(d => d.message));

          if (!blocking) {
            const err = pc.isColorSupported ? msg.output.pretty : msg.output.standard;
            if (err) console.error(err);
          }
          break;
        }
        case 'done': {
          const result: TypecheckResult = {
            errors: [...errors],
            warnings: [...warnings],
            errorCount: msg.errorCount,
            duration: msg.duration,
          };

          notify('typecheck-plugin', {
            added: [],
            removed: [],
            updated: [],
            errors: result.errors,
            warnings: result.warnings,
          });

          if (msg.errorCount) {
            logFailed(
              logger,
              msg.errorCount === 1 ? '1 error' : `${msg.errorCount} errors`,
              msg.duration,
            );
            process.exitCode = 1;
          } else {
            logPassed(logger, msg.duration);
            process.exitCode = 0;
          }

          const run = this.pendingRuns.shift();

          if (onFinish) {
            if (blocking) {
              Promise.resolve()
                .then(() => onFinish(result))
                .then(
                  () => run?.resolve(result),
                  err => {
                    process.exitCode = 1;
                    run?.reject(err);
                  },
                );
            } else {
              Promise.resolve()
                .then(() => onFinish(result))
                .catch(err => {
                  console.error(err);
                  process.exitCode = 1;
                });
              run?.resolve(result);
            }
          } else {
            run?.resolve(result);
          }

          break;
        }
        case 'build':
          throw new Error('Unexpected message from worker: ' + JSON.stringify(msg));
      }
    });

    this.worker.on('error', e => {
      console.error(e);
      process.exitCode = 1;
      for (const run of this.pendingRuns.splice(0)) {
        run.reject(e);
      }
    });

    this.worker.on('exit', code => {
      if (code !== 0) process.exitCode = code;
      const pending = this.pendingRuns.splice(0);
      if (pending.length) {
        const err = new Error(
          code !== 0
            ? `Typecheck worker exited unexpectedly with code ${code}`
            : 'Typecheck worker exited before completing',
        );
        for (const run of pending) {
          run.reject(err);
        }
      }
    });
  }

  start(): Promise<TypecheckResult> {
    let resolve!: (result: TypecheckResult) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<TypecheckResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pendingRuns.push({ promise, resolve, reject });
    this.worker.postMessage(BUILD_MSG);
    return promise;
  }
}

function logStarted(logger: Logger, { build = false, watch = false } = {}) {
  const opts = [build && 'build', watch && 'watch'].filter(Boolean).join(', ');
  const optStr = opts ? pc.cyan(` (${opts})`) : '';

  logger.info('Typecheck started…' + optStr);
}

function logPassed(logger: Logger, duration: number) {
  logger.success('Typecheck passed');
  logger.info(pc.gray(`Typecheck finished in ${duration.toFixed(0)}ms`));
}

function logFailed(logger: Logger, numErrors: string, duration: number) {
  logger.error(`Typecheck failed with ${pc.bold(numErrors)}`);
  logger.info(pc.gray(`Typecheck finished in ${duration.toFixed(0)}ms`));
}
