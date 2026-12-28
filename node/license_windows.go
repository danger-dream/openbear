package node

import _ "embed"

//go:embed desktop/windows/vdd/LICENSE
var displayDriverLicense string

func init() {
	License += "\nUSB Mobile Monitor Virtual Display (Amyuni Technologies)\n" + displayDriverLicense
}
