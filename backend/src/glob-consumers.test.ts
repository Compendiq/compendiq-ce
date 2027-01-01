import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

const fromBackend = createRequire(import.meta.url);
const swaggerUi = fromBackend.resolve('@fastify/swagger-ui');
const assets = join(dirname(swaggerUi), 'static');

describe('glob consumers', () => {
  it('enumerates static routes and excludes ignored files without wildcard serving', async () => {
    // Swagger UI normally uses a wildcard, which does not exercise static’s glob call.
    const app = Fastify();
    try {
      await app.register(createRequire(swaggerUi)('@fastify/static'), {
        root: assets,
        wildcard: false,
        globIgnore: ['**/*.js'],
      });
      const css = await app.inject('/swagger-ui.css');
      expect(css.statusCode).toBe(200);
      expect(css.body).toContain('.swagger-ui');
      expect((await app.inject('/swagger-ui-bundle.js')).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('keeps Sentry’s on-disk and in-memory artifact filters in agreement', async () => {
    // Use the filter directly, without starting a build, telemetry or an upload.
    const fromCore = createRequire(fromBackend.resolve('@sentry/bundler-plugins/core'));
    const { createUploadFilter } = fromCore('./upload-filter.js');
    const { globFiles } = fromCore('./glob.js');
    const { escape } = fromCore('glob');
    const root = escape(assets.replaceAll('\\', '/'));
    const sourcemaps = { assets: [`${root}/swagger-ui{.css,-bundle.js}`], ignore: [`${root}/**/*.css`] };
    const matches = createUploadFilter({ sourcemaps });
    const bundle = join(assets, 'swagger-ui-bundle.js');
    expect(matches(bundle)).toBe(true);
    expect(matches(join(assets, 'swagger-ui.css'))).toBe(false);
    expect(matches(join(assets, 'swagger-ui.js'))).toBe(false);
    expect(await globFiles(sourcemaps.assets, { ignore: sourcemaps.ignore })).toEqual([bundle]);
  });
});
