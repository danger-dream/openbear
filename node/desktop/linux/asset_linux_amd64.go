package linuxdesk

import _ "embed"

//go:embed assets/ffmpeg-amd64.gz
var compressedEncoder []byte
