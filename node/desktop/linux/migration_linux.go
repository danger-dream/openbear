package linuxdesk

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"openbear/node/desktop/transport"
)

func preflight(ctx context.Context, config string) error {
	cfg, err := loadLinuxConfig(config)
	if err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	d, xa, container, user, ok, _ := resolveLinuxTarget(ctx, cfg)
	if !ok {
		return errors.New("桌面不可用")
	}
	if container != "" {
		if err := ensureContainerWorker(ctx, exe, container); err != nil {
			return err
		}
		if !workerDisplay(ctx, exe, d, xa, container, user) {
			return errors.New("容器中的图形会话未就绪")
		}
		return exec.CommandContext(ctx, "docker", "exec", "-u", user, container, containerWorker, "desktop-worker", "--check-encoder").Run()
	}
	if !workerDisplay(ctx, exe, d, xa, "", "") {
		return errors.New("图形会话未就绪")
	}
	return exec.CommandContext(ctx, exe, "desktop-worker", "--check-encoder").Run()
}

func removeContainerWorkers(ctx context.Context, container string, paths ...string) error {
	args := append([]string{"exec", "-u", "0", container, "rm", "-f"}, paths...)
	return exec.CommandContext(ctx, "docker", args...).Run()
}

func RetireLegacy(ctx context.Context, config string) error {
	const unit = "openbear-desktop.service"
	const bin = "/usr/local/bin/openbear-desktop"
	if err := preflight(ctx, config); err != nil {
		return err
	}
	files := []transport.Replacement{{Path: bin}, {Path: bin + ".ffmpeg"}, {Path: "/etc/systemd/system/" + unit}}
	raw, err := os.ReadFile(legacyConfig)
	if err == nil {
		if _, err := os.Stat(config); errors.Is(err, os.ErrNotExist) {
			files = append(files, transport.Replacement{Path: config, Write: func(path string) error { return os.WriteFile(path, raw, 0600) }}, transport.Replacement{Path: legacyConfig})
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ctl := func(args ...string) error { return exec.CommandContext(ctx, "systemctl", args...).Run() }
	enabled, running := ctl("is-enabled", "--quiet", unit) == nil, ctl("is-active", "--quiet", unit) == nil
	stop := func() error {
		if enabled {
			return ctl("disable", "--now", unit)
		}
		if running {
			return ctl("stop", unit)
		}
		return nil
	}
	restore := func() error {
		recoverCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		run := func(args ...string) error { return exec.CommandContext(recoverCtx, "systemctl", args...).Run() }
		err := run("daemon-reload")
		if enabled {
			err = errors.Join(err, run("enable", unit))
		}
		if running {
			err = errors.Join(err, run("start", unit))
		}
		return err
	}
	err = transport.ReplaceService(files, stop, func() error {
		if err := ctl("daemon-reload"); err != nil {
			return err
		}
		if err := preflight(ctx, config); err != nil {
			return err
		}
		cfg, err := loadLinuxConfig(config)
		if err != nil {
			return err
		}
		if cfg.DockerContainer != "" {
			return removeContainerWorkers(ctx, cfg.DockerContainer, "/tmp/openbear-desktop-worker", "/tmp/openbear-desktop-worker.ffmpeg")
		}
		return nil
	}, restore)
	if err == nil {
		_ = os.Remove(filepath.Dir(legacyConfig))
	}
	return err
}

func Cleanup(ctx context.Context, config string) error {
	cfg, err := loadLinuxConfig(config)
	if err != nil {
		return err
	}
	if cfg.DockerContainer != "" && dockerContainerRunning(ctx, cfg.DockerContainer) {
		if err := removeContainerWorkers(ctx, cfg.DockerContainer, containerWorker); err != nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err := os.Remove(config); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
