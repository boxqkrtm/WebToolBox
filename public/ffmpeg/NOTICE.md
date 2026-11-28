# FFmpeg WebAssembly core

`ffmpeg-core.js` and `ffmpeg-core.wasm` are a WebAssembly build of [FFmpeg](https://ffmpeg.org/)
n5.1.4, licensed under the GNU Lesser General Public License, version 2.1 or later
(see `COPYING.LGPLv2.1`). It is built without `--enable-gpl` or `--enable-nonfree`.

Only royalty-free codecs are included (VP8, VP9, Theora, Opus, Vorbis, FLAC, MP3, PCM, GIF,
WebP, PNG, JPEG). H.264, HEVC, AAC and similar codecs are left to the browser.

How to rebuild it from source: `scripts/ffmpeg-wasm/build.sh` in
https://github.com/boxqkrtm/WebToolBox. The script pins every source it downloads:

- FFmpeg n5.1.4: https://github.com/FFmpeg/FFmpeg/tree/n5.1.4
- ffmpeg.wasm bindings (commit f876f90): https://github.com/ffmpegwasm/ffmpeg.wasm
- libvpx v1.13.1, libopus v1.3.1, libvorbis v1.3.3, libogg v1.3.4, libwebp v1.3.2,
  zlib v1.2.11 (BSD-style licenses), from https://github.com/ffmpegwasm

The page loads the core at runtime from this folder. You can replace it with your own build of
the same interface.
