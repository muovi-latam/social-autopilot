#!/usr/bin/env node
// Builds the Claude Desktop extension: an MCP Bundle (.mcpb, https://github.com/modelcontextprotocol/mcpb)
// that runs `social-autopilot mcp` on the Node.js that ships with Claude Desktop, with no
// terminal, Node install or Docker. One bundle per system, built on that system: the keychain
// (@napi-rs/keyring), images (sharp, resvg) and ffmpeg (ffmpeg-static) are native binaries
// that npm installs for the machine it runs on. PGlite (the embedded Postgres) is WebAssembly.
//
//   npm run pack:mcpb [-- --version 1.2.3] [--skip-build]
//
// Output: build/mcpb/social-autopilot-<version>-<platform>-<arch>.mcpb, validated and packed
// with the official CLI (@anthropic-ai/mcpb).
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** The official MCPB CLI, pinned: it validates the manifest and writes the archive. */
export const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';

/** The extension's privacy policy: PRIVACY.md on main, as the manifest's privacy_policies. */
export const PRIVACY_POLICY_URL =
  'https://github.com/muovi-latam/social-autopilot/blob/main/PRIVACY.md';

/** The systems Claude Desktop runs on, and so the bundles built. */
export const TARGETS = ['darwin-arm64', 'darwin-x64', 'win32-x64'];

/** The workspace packages the server imports; they go into node_modules as real folders. */
const PACKAGES = ['core', 'llm', 'render', 'sources'];

const root = join(import.meta.dirname, '..');
/**
 * npm itself, run by this Node: `npm run pack:mcpb` says where its CLI is (npm_execpath), so no
 * shell is needed on Windows (where npm is a .cmd) and paths with spaces stay whole.
 */
function npm(args, options = {}) {
  const cli = process.env.npm_execpath;
  const [command, prefix] =
    cli && /npm-cli\.c?js$/.test(cli) ? [process.execPath, [cli]] : ['npm', []];
  console.log(`> npm ${args.join(' ')}`);
  execFileSync(command, [...prefix, ...args], {
    stdio: 'inherit',
    shell: command === 'npm' && process.platform === 'win32',
    ...options,
  });
}

/** The official MCPB CLI. */
const mcpb = (args) => npm(['exec', '--yes', `--package=${MCPB_CLI}`, '--', 'mcpb', ...args]);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** Every symlink under a folder (none may be left: a zip keeps files, not links). */
function symlinksUnder(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) found.push(path);
    else if (entry.isDirectory()) found.push(...symlinksUnder(path));
  }
  return found;
}

/** Removes every node_modules/.bin (command links, not needed to run the server). */
function removeBinFolders(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (entry.name === '.bin') rmSync(path, { recursive: true, force: true });
    else removeBinFolders(path);
  }
}

function sizeOf(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((total, name) => total + sizeOf(join(path, name)), 0);
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The manifest (spec: MANIFEST.md of the mcpb repository, manifest_version 0.3). */
export function buildManifest({ version, platform, tools }) {
  return {
    manifest_version: '0.3',
    name: 'social-autopilot',
    display_name: 'Social Autopilot',
    version,
    description:
      'Plan, write and check your social media posts with Claude; a person approves every post in the local dashboard.',
    long_description:
      'Social Autopilot runs on this computer, with its data in a folder of yours. Claude reads your sources and brand kit, plans the week, writes the posts and revises them until the checks pass. It never approves, schedules or publishes: every post gets a link, and a person approves it in the dashboard (started on demand at http://127.0.0.1) and posts it, by hand by default. Text needs no AI keys: Claude writes it. Open source (MIT).',
    author: { name: 'Muovi Tech S.A.S.' },
    repository: { type: 'git', url: 'https://github.com/muovi-latam/social-autopilot.git' },
    homepage: 'https://github.com/muovi-latam/social-autopilot',
    documentation: 'https://github.com/muovi-latam/social-autopilot#install-in-claude-desktop',
    support: 'https://github.com/muovi-latam/social-autopilot/issues',
    // Required when the extension connects to external services that process user data
    // (MANIFEST.md, privacy_policies); the policy names each service and links its own policy.
    privacy_policies: [PRIVACY_POLICY_URL],
    icon: 'icon.png',
    server: {
      type: 'node',
      entry_point: 'server/index.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.js'],
        env: {
          DATA_DIR: '${user_config.data_dir}',
          BRAND_KIT_DIR: '${user_config.brand_kit_dir}',
          ANTHROPIC_API_KEY: '${user_config.anthropic_api_key}',
          GEMINI_API_KEY: '${user_config.gemini_api_key}',
        },
      },
    },
    tools,
    tools_generated: false,
    prompts_generated: false,
    keywords: ['social media', 'content calendar', 'instagram', 'linkedin', 'marketing'],
    license: 'MIT',
    compatibility: {
      platforms: [platform],
      runtimes: { node: '>=22.13.0' },
    },
    user_config: {
      data_dir: {
        type: 'directory',
        title: 'Data folder',
        description:
          'Where the posts, the database and the media library are kept. Leave empty for the system folder for app data (macOS: ~/Library/Application Support/social-autopilot; Windows: %APPDATA%\\social-autopilot).',
        required: false,
      },
      brand_kit_dir: {
        type: 'directory',
        title: 'Brand kit folder',
        description:
          'Only if you keep a brand kit folder of your own. Leave empty: ask Claude to set up your brand from your website, and it starts a kit in the data folder.',
        required: false,
      },
      anthropic_api_key: {
        type: 'string',
        title: 'Anthropic API key (optional)',
        description:
          'Only for the app to plan and draft on its own. Not needed when Claude writes the posts. Kept in the system keychain.',
        sensitive: true,
        required: false,
      },
      gemini_api_key: {
        type: 'string',
        title: 'Gemini API key (optional)',
        description:
          "Only for the app's own checks by a second model and for generated images. Kept in the system keychain.",
        sensitive: true,
        required: false,
      },
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      'skip-build': { type: 'boolean', default: false },
      out: { type: 'string', default: join(root, 'build', 'mcpb') },
    },
  });
  const target = `${process.platform}-${process.arch}`;
  if (!TARGETS.includes(target)) {
    throw new Error(`no extension for ${target}: Claude Desktop runs on ${TARGETS.join(', ')}`);
  }
  const version = (values.version ?? readJson(join(root, 'package.json')).version).replace(
    /^v/,
    '',
  );
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`--version ${version} is not a semantic version`);
  }

  if (!values['skip-build']) npm(['run', 'build'], { cwd: root });
  for (const built of [
    'apps/server/dist/cli.js',
    'apps/web/dist/index.html',
    ...PACKAGES.map((p) => `packages/${p}/dist/index.js`),
  ]) {
    if (!existsSync(join(root, built))) throw new Error(`${built} is missing: run npm run build`);
  }

  const out = values.out;
  const stage = join(out, `stage-${target}`);
  const server = join(stage, 'server');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(server, { recursive: true });

  // 1. The production dependencies of the server, from the lockfile, as the Docker image
  //    installs them. ffmpeg-static downloads the ffmpeg of this system.
  const manifests = [
    'package.json',
    'package-lock.json',
    ...PACKAGES.map((p) => `packages/${p}/package.json`),
    'apps/server/package.json',
    'apps/web/package.json',
  ];
  for (const file of manifests) cpSync(join(root, file), join(server, file));
  const env = { ...process.env };
  delete env.FFMPEG_BIN;
  npm(
    [
      'ci',
      '--omit=dev',
      '--workspace',
      'apps/server',
      '--include-workspace-root=false',
      '--no-audit',
      '--no-fund',
    ],
    { cwd: server, env },
  );

  // 2. The built app, laid out as in the repository: the server finds its prompts, the skills
  //    files, the example configs and the web app from apps/server/dist (config.ts, REPO_ROOT).
  const copy = (from, to = from) => cpSync(join(root, from), join(server, to), { recursive: true });
  for (const p of PACKAGES) copy(`packages/${p}/dist`);
  copy('packages/render/fonts');
  copy('apps/server/dist');
  copy('apps/server/prompts');
  copy('apps/web/dist');
  // The skills/_lib files the server reads, as the server lists them.
  const { SERVER_SKILL_FILES } = await import(
    pathToFileURL(join(root, 'apps/server/dist/skillsLib.js')).href
  );
  for (const file of SERVER_SKILL_FILES) copy(`skills/_lib/${file}`);
  copy('brands/example');
  copy('models.example.yaml');
  copy('sources.example.yaml');

  // 3. The workspace packages become real folders in node_modules; the links go.
  const scope = join(server, 'node_modules', '@social-autopilot');
  for (const name of existsSync(scope) ? readdirSync(scope) : []) unlinkSync(join(scope, name));
  mkdirSync(scope, { recursive: true });
  for (const p of PACKAGES) renameSync(join(server, 'packages', p), join(scope, p));
  rmSync(join(server, 'packages'), { recursive: true });
  removeBinFolders(join(server, 'node_modules'));
  rmSync(join(server, 'node_modules', '.package-lock.json'), { force: true });
  rmSync(join(server, 'package-lock.json'));
  rmSync(join(server, 'apps', 'web', 'package.json'));
  const links = symlinksUnder(server);
  if (links.length > 0) {
    throw new Error(`symlinks left in the bundle: ${links.map((l) => relative(stage, l))}`);
  }

  // 4. The entry point, what it was built for, and the version the server reports.
  writeJson(join(server, 'package.json'), {
    name: 'social-autopilot-extension',
    version,
    private: true,
    license: 'MIT',
    type: 'module',
  });
  const serverPackage = readJson(join(server, 'apps/server/package.json'));
  writeJson(join(server, 'apps/server/package.json'), { ...serverPackage, version });
  cpSync(join(root, 'packaging/mcpb/index.js'), join(server, 'index.js'));
  writeJson(join(server, 'bundle.json'), {
    version,
    platform: process.platform,
    arch: process.arch,
  });

  // 5. The manifest, its icon, and the licences.
  const { TOOLS, TOOL_NAMES } = await import(
    pathToFileURL(join(root, 'apps/server/dist/assistant/tools.js')).href
  );
  const tools = TOOL_NAMES.map((name) => ({ name, description: TOOLS[name].description }));
  writeJson(
    join(stage, 'manifest.json'),
    buildManifest({ version, platform: process.platform, tools }),
  );
  // sharp, as the bundle has it for this system.
  const sharp = createRequire(join(server, 'index.js'))('sharp');
  await sharp(join(root, 'packaging/mcpb/icon.svg'))
    .resize(512, 512)
    .png()
    .toFile(join(stage, 'icon.png'));
  cpSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
  cpSync(join(root, 'THIRD_PARTY_NOTICES.md'), join(stage, 'THIRD_PARTY_NOTICES.md'));

  // 6. Validated and packed by the official CLI.
  const file = join(out, `social-autopilot-${version}-${target}.mcpb`);
  rmSync(file, { force: true });
  mcpb(['validate', join(stage, 'manifest.json')]);
  mcpb(['pack', stage, file]);
  console.log(
    `\n${relative(root, file)}: ${mb(statSync(file).size)} (unpacked ${mb(sizeOf(stage))}; ` +
      `node_modules ${mb(sizeOf(join(server, 'node_modules')))})`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`pack-mcpb: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
