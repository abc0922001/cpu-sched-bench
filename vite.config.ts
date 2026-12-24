import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * input-switch-polyfill@1.12.0 內部以 fetch(import.meta.resolve('./input-switch-polyfill.css'))
 * 動態載入樣式；Vite 預設不會打包該 CSS，需於 build 產出至 assets/ 以避免子路徑 404。
 */
function emitSwitchPolyfillCss(): Plugin {
  return {
    name: 'emit-input-switch-polyfill-css',
    apply: 'build',
    generateBundle() {
      const cssPath = resolve(
        process.cwd(),
        'node_modules/input-switch-polyfill/input-switch-polyfill.css',
      );
      this.emitFile({
        type: 'asset',
        fileName: 'assets/input-switch-polyfill.css',
        source: readFileSync(cssPath, 'utf8'),
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [emitSwitchPolyfillCss()],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  worker: {
    format: 'es',
  },
});
