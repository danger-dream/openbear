package linuxdesk

import _ "embed"

//go:embed assets/ffmpeg-arm64.gz
var compressedEncoder []byte
