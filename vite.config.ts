import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * public/map/ に置かれた .hexmap の一覧(map/index.json)を自動生成する。
 * 静的ホスティングではフォルダの中身を列挙できないため、ビルド時に生成し、
 * 開発サーバーではリクエストのたびにフォルダを走査して返す。
 * マップを追加するときは public/map/ に .hexmap を置くだけでよい
 */
function mapIndexPlugin(): Plugin {
  const scan = (): string[] => {
    const dir = join(process.cwd(), 'public', 'map');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith('.hexmap')).sort();
  };
  return {
    name: 'map-index',
    configureServer(server) {
      server.middlewares.use('/map/index.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(scan()));
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'map/index.json', source: JSON.stringify(scan()) });
    },
  };
}

// GitHub Pages のサブパス(/hex-senki/)でも動くよう、相対パスでビルドする
export default defineConfig({
  base: './',
  plugins: [mapIndexPlugin()],
  // 要件7: AI Worker(Comlink)を ES Modules 形式で出力する
  worker: {
    format: 'es',
  },
  build: {
    // Phaser を含むためチャンク警告の閾値を上げる
    chunkSizeWarningLimit: 2200,
  },
});
