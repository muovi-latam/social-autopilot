# Third-party notices

social-autopilot is MIT-licensed (see [LICENSE](LICENSE)). The npm dependencies keep their own licences, listed in `package-lock.json`. This file covers the parts whose licence is not MIT-compatible in the usual sense, or that ship native binaries.

## ffmpeg (bundled for the local app)

- **What:** the `ffmpeg` program that renders videos when `social-autopilot start` runs on a computer without ffmpeg. It comes from the npm package [`ffmpeg-static`](https://github.com/eugeneware/ffmpeg-static) 5.3.0, an optional dependency of `packages/render`, whose install script downloads the binary for the system from that project's [`b6.1.1` release](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1): macOS arm64 and x64, Windows x64, Linux x64 (and others). Download size 19 to 30 MB compressed, 45 to 83 MB on disk.
- **Licence:** the `ffmpeg-static` package and the binaries are under the **GNU General Public License v3 or later**: the builds include GPL parts (libx264, the H.264 encoder platforms need). The licence text and FFmpeg's own notice are installed next to the binary (`node_modules/ffmpeg-static/LICENSE`, `ffmpeg.LICENSE`, `ffmpeg.README`).
- **Builders and sources:** Windows by [gyan.dev](https://www.gyan.dev/ffmpeg/builds/), Linux by [John Van Sickle](https://johnvansickle.com/ffmpeg/), macOS by [evermeet.cx](https://evermeet.cx/ffmpeg/) (x64) and [OSXExperts](https://osxexperts.net/) (arm64). FFmpeg's source is at [ffmpeg.org](https://ffmpeg.org/download.html).
- **How it is used:** run as a separate program with `execFile` and an argument array; it is never linked into this code, and this repository does not contain or redistribute the binary (npm downloads it from the `ffmpeg-static` release). If you redistribute an installation that includes it, the GPL's terms for the binary apply to that distribution.
- **Why not an LGPL build:** an LGPL build cannot include libx264, and the LGPL builds published on npm have no software H.264 encoder on Linux (only hardware ones), so they cannot render Instagram-ready videos there.
- **Turning it off:** `FFMPEG_PATH` points the app at another ffmpeg (the Docker image uses Alpine's), and `FFMPEG_BIN=/path/to/ffmpeg` at install time makes `ffmpeg-static` skip its download. The package is optional: an install without it falls back to `ffmpeg` on `PATH`.

## @napi-rs/keyring (the system keychain)

- **What:** [`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node) 2.x, a dependency of `apps/server`: Node bindings to the Rust [`keyring`](https://github.com/open-source-cooperative/keyring-rs) crate, with prebuilt native binaries per system (about 0.3 to 1.2 MB). The local app keeps API keys in the macOS Keychain, the Windows Credential Manager or the Linux Secret Service through it.
- **Licence:** MIT (the bindings); the Rust crates it is built from are MIT or Apache-2.0.

## Fonts

The fonts bundled with `packages/render` are under the SIL Open Font License 1.1; each licence is next to its font in `packages/render/fonts`.
