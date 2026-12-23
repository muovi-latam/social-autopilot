#!/usr/bin/env node
// The `social-autopilot` command. The program is the server's build (`npm run build`).
try {
  await import('../dist/cli.js');
} catch (error) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes('cli.js')) {
    console.error(
      'social-autopilot is not built yet: run `npm run build` in the repository first.',
    );
    process.exit(1);
  }
  throw error;
}
