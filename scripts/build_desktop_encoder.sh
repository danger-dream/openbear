#!/bin/sh
# Build the standalone, static FFmpeg fallback for the Go X11 capture pipe.
# Build hosts: Debian amd64 with build-essential, nasm, pkg-config, curl, xz-utils
# and gcc-aarch64-linux-gnu for arm64. No distro libraries needed on the target.
set -eu
arch=${1:?amd64 or arm64}
out=${2:?output directory}
case "$arch" in
    amd64) host=x86_64-linux-gnu; cpu=x86_64 ;;
    arm64) host=aarch64-linux-gnu; cpu=aarch64 ;;
    *) exit 2 ;;
esac
mkdir -p "$out"
out=$(cd "$out" && pwd)
recipe=$(realpath "$0")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
prefix="$work/compiled"
jobs=${JOBS:-8}
cd "$work"
get() {
    name=${1##*/}
    mkdir "$2"
    if [ -n "${ENCODER_SOURCE_DIR:-}" ]; then
        cp "$ENCODER_SOURCE_DIR/$name" "$2/$name"
    else
        curl --proto '=https' --proto-redir '=https' --retry 2 -fsSL "https://deb.debian.org/debian/pool/main/$1" -o "$2/$name"
    fi
    echo "$3  $2/$name" | sha256sum -c -
    mkdir "$2/src"
    tar --no-same-owner --strip-components=1 -xf "$2/$name" -C "$2/src"
}
get x/x264/x264_0.164.3108+git31e19f9.orig.tar.gz x264 41606cb8e788a7f8c4514290646d4ba5c7bc68d9e1ccd1a73f446a90546913eb
get f/ffmpeg/ffmpeg_7.1.6.orig.tar.xz ffmpeg d1406dea139dba8b99409d78222272fe25fe30cc5dad7e11c70874f45e4ed17f
(cd x264/src && ./configure --prefix="$prefix" --host="$host" --cross-prefix="$host-" --enable-static \
    --bit-depth=8 --chroma-format=420 --disable-cli --disable-opencl --disable-lavf --disable-swscale \
    && make -j"$jobs" && make install-lib-static)
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
(cd ffmpeg/src && ./configure --arch="$cpu" --target-os=linux --cross-prefix="$host-" --enable-cross-compile \
    --pkg-config=pkg-config --pkg-config-flags=--static --extra-ldflags=-static --disable-autodetect \
    --disable-everything --disable-network --disable-shared --enable-static --disable-doc --disable-debug \
    --enable-gpl --enable-libx264 --enable-ffmpeg --disable-ffplay --disable-ffprobe --enable-protocol=pipe \
    --enable-encoder=libx264 --enable-decoder=rawvideo --enable-demuxer=rawvideo --enable-muxer=avi \
    --enable-filter=scale,setsar,format --enable-bsf=h264_metadata --enable-parser=h264 && make -j"$jobs" ffmpeg)
if "$host-readelf" -l ffmpeg/src/ffmpeg | grep -q INTERP; then echo 'encoder must be static' >&2; exit 1; fi
install -m 0755 ffmpeg/src/ffmpeg "$out/ffmpeg-$arch"
cp ffmpeg/src/COPYING.GPLv2 "$out/COPYING.GPLv2"
# Ship the corresponding sources and exact build recipe alongside the downloadable binaries.
cp "$recipe" build_desktop_encoder.sh
tar --owner=0 --group=0 --mtime=@0 -cf "$out/encoder-source.tar" --transform='s|.*/||' x264/*.tar.gz ffmpeg/*.tar.xz build_desktop_encoder.sh
