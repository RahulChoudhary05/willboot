import { defineConfig } from 'tsdown';
export default defineConfig({ entry: ['src/cli.ts', 'src/worker.ts'], format: 'esm', platform: 'node', target: 'node22.12', dts: false, clean: true });
