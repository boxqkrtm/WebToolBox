# FFmpeg components for the royalty-free studio core, sourced by build.sh.
# Containers are format specs and stay enabled; only royalty-free codecs are compiled.
_join() { local IFS=,; echo "$*"; }

FFMPEG_COMPONENTS=(
  --enable-protocol="$(_join file pipe)"
  --enable-demuxer="$(_join mov matroska avi ogg wav aiff mp3 flac gif apng image2 concat \
    image_png_pipe image_webp_pipe image_jpeg_pipe image_gif_pipe ivf)"
  --enable-muxer="$(_join mp4 mov webm matroska ogg opus wav gif webp apng image2 null)"
  --enable-decoder="$(_join vp8 vp9 libvpx_vp8 libvpx_vp9 theora gif webp png apng mjpeg bmp ffv1 rawvideo \
    opus libopus vorbis flac mp3 mp3float pcm_s16le pcm_s16be pcm_s24le pcm_s32le pcm_f32le pcm_u8 \
    pcm_alaw pcm_mulaw)"
  --enable-encoder="$(_join libvpx_vp8 libvpx_vp9 libopus libvorbis gif libwebp libwebp_anim png apng \
    rawvideo wrapped_avframe pcm_s16le)"
  --enable-parser="$(_join vp8 vp9 opus vorbis flac mpegaudio png gif webp mjpeg)"
  --enable-bsf="$(_join vp9_superframe vp9_superframe_split vp9_metadata null)"
  --enable-filter="$(_join trim atrim setpts asetpts atempo crop scale fps split palettegen paletteuse \
    select mpdecimate format aformat aresample null anull transpose hflip vflip rotate copy setsar \
    pad concat)"
)
