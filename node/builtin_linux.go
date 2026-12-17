package node

import (
	"context"
	"os/exec"

	"openbear/node/desktop/linux"
	"openbear/node/desktop/transport"
)

func desktopOptions(config string) transport.ServeOptions { return linuxdesk.Options(config) }
func RunDesktopWorker(args []string) error                { return linuxdesk.Worker(args) }
func migrateDesktop(ctx context.Context, config string) error {
	return linuxdesk.RetireLegacy(ctx, config)
}
func removeLegacyDesktop(ctx context.Context, bin string) error {
	return exec.CommandContext(ctx, bin, "--uninstall").Run()
}
func cleanupBuiltin(ctx context.Context, config string) error { return linuxdesk.Cleanup(ctx, config) }
