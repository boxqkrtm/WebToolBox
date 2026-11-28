#!/usr/bin/env bash
# Builds the royalty-free, LGPL ffmpeg.wasm core served from public/ffmpeg/.
#
# Only royalty-free codecs are compiled in: VP8/VP9, AV1 (decode), Theora,
# Opus, Vorbis, FLAC, MP3 (expired patents), PCM, GIF, WebP, PNG, JPEG.
# No H.264/HEVC/AAC/AC-3 code is included; those are left to the browser.
#
# Usage (Linux or WSL, needs git, cmake, autoconf, automake, libtool, python3):
#   scripts/ffmpeg-wasm/build.sh [work-dir]
# Output: <work-dir>/dist/ffmpeg-core.{js,wasm}
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="${1:-$HOME/ffmpeg-wasm-build}"
EMSDK_VERSION=3.1.40
FFMPEG_WASM_COMMIT=f876f90         # ffmpegwasm/ffmpeg.wasm (core 0.12.10 bindings)
FFMPEG_VERSION=n5.1.4

mkdir -p "$WORK_DIR"
cd "$WORK_DIR"

if [ ! -d emsdk ]; then
  git clone -q https://github.com/emscripten-core/emsdk.git
fi
(cd emsdk && ./emsdk install "$EMSDK_VERSION" && ./emsdk activate "$EMSDK_VERSION") >/dev/null
# shellcheck disable=SC1091
source emsdk/emsdk_env.sh >/dev/null

export INSTALL_DIR="$WORK_DIR/opt"
export FFMPEG_ST=yes
export CFLAGS="-I$INSTALL_DIR/include -O3 -msimd128"
export CXXFLAGS="$CFLAGS"
export LDFLAGS="-L$INSTALL_DIR/lib $CFLAGS"
export EM_PKG_CONFIG_PATH="$INSTALL_DIR/lib/pkgconfig:$EMSDK/upstream/emscripten/system/lib/pkgconfig"
export EM_TOOLCHAIN_FILE="$EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake"
export PKG_CONFIG_PATH="$EM_PKG_CONFIG_PATH"
mkdir -p "$INSTALL_DIR"

if [ ! -d ffmpeg.wasm ]; then
  git clone -q https://github.com/ffmpegwasm/ffmpeg.wasm.git
fi
git -C ffmpeg.wasm checkout -q "$FFMPEG_WASM_COMMIT"
RECIPES="$WORK_DIR/ffmpeg.wasm/build"

# name repo ref recipe
LIBS=(
  "libvpx https://github.com/ffmpegwasm/libvpx.git v1.13.1 libvpx.sh"
  "ogg https://github.com/ffmpegwasm/Ogg.git v1.3.4 ogg.sh"
  "opus https://github.com/ffmpegwasm/opus.git v1.3.1 opus.sh"
  "vorbis https://github.com/ffmpegwasm/vorbis.git v1.3.3 vorbis.sh"
  "zlib https://github.com/ffmpegwasm/zlib.git v1.2.11 zlib.sh"
  "libwebp https://github.com/ffmpegwasm/libwebp.git v1.3.2 libwebp.sh"
)

for entry in "${LIBS[@]}"; do
  read -r name repo ref recipe <<<"$entry"
  if [ -f "lib-$name.done" ]; then continue; fi
  rm -rf "lib-$name"
  git clone -q --depth 1 -b "$ref" "$repo" "lib-$name"
  (cd "lib-$name" && bash -x "$RECIPES/$recipe")
  touch "lib-$name.done"
done

if [ ! -d ffmpeg ]; then
  git clone -q --depth 1 -b "$FFMPEG_VERSION" https://github.com/FFmpeg/FFmpeg.git ffmpeg
fi
cd ffmpeg
rm -rf src && mkdir -p src
cp -r "$WORK_DIR/ffmpeg.wasm/src/bind" "$WORK_DIR/ffmpeg.wasm/src/fftools" src/

# shellcheck source=components.sh
source "$SCRIPT_DIR/components.sh"
if [ ! -f ../ffmpeg.done ]; then
  make distclean >/dev/null 2>&1 || true
  bash -x "$RECIPES/ffmpeg.sh" \
    --disable-everything \
    --disable-network \
    --enable-zlib \
    --enable-libvpx \
    --enable-libopus \
    --enable-libvorbis \
    --enable-libwebp \
    "${FFMPEG_COMPONENTS[@]}"
  touch ../ffmpeg.done
fi

# Fail the build if a patent-encumbered codec slipped in.
if grep -hE '^#define CONFIG_[A-Z0-9_]*(H264|HEVC|AAC|AC3|MPEG4|H263|MPEG2|X26[45])[A-Z0-9_]*_(DECODER|ENCODER) 1' \
  config.h config_components.h 2>/dev/null; then
  echo "patent-encumbered codec enabled" >&2
  exit 1
fi

embuilder build sdl2 >/dev/null
mkdir -p "$WORK_DIR/dist"
# libpostproc is GPL-only and not built for this LGPL core.
sed -e '/-Llibpostproc/d' -e '/-lpostproc/d' "$RECIPES/ffmpeg-wasm.sh" > ffmpeg-wasm-lgpl.sh
bash -x ffmpeg-wasm-lgpl.sh \
  -lvpx -logg -lvorbis -lvorbisenc -lvorbisfile -lopus -lz -lwebpmux -lwebp -lsharpyuv \
  -o "$WORK_DIR/dist/ffmpeg-core.js"
echo "built $WORK_DIR/dist"
