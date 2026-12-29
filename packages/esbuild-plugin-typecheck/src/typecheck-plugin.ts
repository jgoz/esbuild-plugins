import type { Plugin } from 'esbuild';

import { TypecheckRunner } from './typecheck-runner';
import type { TypecheckPluginOptions, TypecheckResult } from './types';

export function typecheckPlugin({
  blocking,
  configFile,
  watch,
  ...options
}: TypecheckPluginOptions = {}): Plugin {
  if (blocking && watch) {
    throw new Error('The "blocking" option cannot be used with "watch" mode.');
  }

  return {
    name: 'typecheck-plugin',
    setup(build) {
      const { absWorkingDir = process.cwd(), tsconfig } = build.initialOptions;

      const runner = new TypecheckRunner({
        ...options,
        absWorkingDir,
        blocking,
        configFile: configFile ?? tsconfig,
        watch,
      });

      let currentRun: Promise<TypecheckResult> | undefined;

      build.onStart(() => {
        currentRun = runner.start();
        // Prevent unhandledRejection if the worker fails before onEnd attaches its
        // handler (or in non-blocking mode); `await currentRun` still observes it.
        currentRun.catch(() => {});
      });

      if (blocking) {
        build.onEnd(async () => {
          if (!currentRun) return;
          const { errors, warnings, errorCount } = await currentRun;
          if (errorCount > 0 && errors.length === 0) {
            return {
              errors: [
                {
                  pluginName: 'esbuild-plugin-typecheck',
                  text: `Typecheck failed with ${errorCount} error${errorCount === 1 ? '' : 's'}`,
                },
              ],
              warnings,
            };
          }
          return { errors, warnings };
        });
      }
    },
  };
}
