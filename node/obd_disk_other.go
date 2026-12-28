//go:build !darwin

package node

import (
	"context"
	"errors"
)

func obdFileAccessGuide(context.Context) error {
	return errors.New("desktop_platform_unsupported")
}
