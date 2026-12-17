package node

import (
	"context"
	"os/exec"

	"openbear/node/desktop/transport"
	"openbear/node/desktop/windows"
)

func desktopOptions(config string) transport.ServeOptions { return windesk.Options(config) }
func RunDesktopWorker(args []string) error                { return windesk.Worker(args) }

func migrateDesktop(ctx context.Context, config string) error {
	return windesk.RetireLegacy(ctx, config)
}
func removeLegacyDesktop(ctx context.Context, bin string) error {
	return exec.CommandContext(ctx, bin, "--uninstall").Run()
}
func cleanupBuiltin(ctx context.Context, config string) error { return windesk.Cleanup(config) }
