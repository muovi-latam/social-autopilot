// The Claude Desktop extension's entry point (manifest.json, server.entry_point): it runs
// `social-autopilot mcp` from the files next to it. scripts/pack-mcpb.mjs copies it into the
// bundle as server/index.js, with the built app around it laid out as in the repository.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const bundle = JSON.parse(readFileSync(join(here, 'bundle.json'), 'utf8'));

// The native parts (keychain, images, ffmpeg) are built for one system: say so plainly when the
// bundle of another one was installed.
if (bundle.platform !== process.platform || bundle.arch !== process.arch) {
  console.error(
    `social-autopilot: this extension is the ${bundle.platform}-${bundle.arch} build and this ` +
      `computer is ${process.platform}-${process.arch}: install the matching .mcpb from the release.`,
  );
  process.exit(1);
}

// An optional setting the person left empty reaches the server as its literal placeholder
// ("${user_config.data_dir}", as the MCPB host substitutes only the values it has): unset it,
// so the app's own default applies.
for (const [name, value] of Object.entries(process.env)) {
  if (value === '' || /^\$\{user_config\.[^}]*\}$/.test(value ?? ''))
    Reflect.deleteProperty(process.env, name);
}

// The extension's own folder is replaced at every update: what the tools write (the sources
// file) lives in the data folder instead.
if (!process.env.SOURCES_CONFIG) {
  const { resolveDataDir } = await import('./apps/server/dist/db/dataDir.js');
  process.env.SOURCES_CONFIG = join(resolveDataDir(process.env.DATA_DIR), 'sources.yaml');
}

process.argv.splice(2, process.argv.length - 2, 'mcp');
await import('./apps/server/dist/cli.js');
