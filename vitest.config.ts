import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The dev Mac crashes under parallel load: keep test workers small.
    maxWorkers: 2,
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{apps,packages,modules}/*/src/**/*.test.ts'],
          exclude: ['**/*.int.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: [
            '{apps,packages,modules}/*/src/**/*.int.test.ts',
            'tests/scenarios/**/*.int.test.ts',
          ],
          fileParallelism: false,
        },
      },
    ],
  },
});
