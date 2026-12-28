package node

import (
	"context"
	"errors"
	"os/exec"

	"openbear/node/desktop/mac"
	"openbear/node/desktop/transport"
)

func desktopOptions(config string) transport.ServeOptions {
	return macdesk.Options(config, macdesk.ValidAgent)
}
func RunDesktopWorker(args []string) error {
	return errors.New("macOS 由图形会话启动桌面助手")
}

func removeLegacyDesktop(ctx context.Context, bin string) error {
	return exec.CommandContext(ctx, bin, "--uninstall").Run()
}
func cleanupBuiltin(ctx context.Context, config string) error { return macdesk.Cleanup() }
func migrateDesktop(ctx context.Context, config string) error { return macdesk.RetireLegacy(ctx) }
