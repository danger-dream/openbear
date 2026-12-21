//go:build !windows

package main

import (
	"context"
	"errors"
	"log"
	"os"
	"syscall"

	"openbear/node"
	"openbear/node/mesh"
)

// serve runs the node; after an update it execs the new binary in place, so
// systemd or launchd keep supervising the same process.
func serve(ctx context.Context, stop func(), configPath string, logger *log.Logger, run func(context.Context) error) error {
	logConfig := configPath
	if mesh.OpenWrt() {
		// OpenWrt routers have small flash; procd captures stderr to syslog.
		logConfig = ""
	}
	closeLog := attachNodeLog(logConfig, logger, true)
	defer closeLog()

	err := run(ctx)
	if !errors.Is(err, node.ErrRestart) {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	logger.Print("updated; restarting")
	closeLog()
	stop()
	return syscall.Exec(exe, os.Args, os.Environ())
}

func meshRun(ctx context.Context, dir string) error { return mesh.Run(ctx, dir) }
