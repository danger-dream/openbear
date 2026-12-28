package windesk

// A connected console with no signed-in user is not an active desktop.
type desktopSeat struct {
	active, detached, console, valid, unlocked bool
}

type desktopState struct {
	Kind    string `json:"kind"`
	Surface string `json:"surface"`
	Ready   bool   `json:"ready"`
	Message string `json:"message"`
}

func desktopPresence(seats []desktopSeat) desktopState {
	var selected *desktopSeat
	detached := false
	for i := range seats {
		seat := &seats[i]
		detached = detached || seat.detached
		if !seat.active {
			continue
		}
		if selected != nil {
			return desktopState{"ambiguous", "", false, "有多个活动桌面，未自动选择或切换用户。"}
		}
		selected = seat
	}
	if selected == nil {
		if detached {
			return desktopState{"disconnected", "", false, "Windows 用户会话已断开，原来的程序可能仍在运行。"}
		}
		return desktopState{"signin", "console", false, "Windows 当前停在登录界面。"}
	}
	surface := "remote"
	if selected.console {
		surface = "console"
	}
	if !selected.valid {
		return desktopState{"unknown", surface, false, "暂时无法确定 Windows 的锁定状态。"}
	}
	if !selected.unlocked {
		return desktopState{"locked", surface, false, "Windows 已锁定。"}
	}
	if selected.console {
		return desktopState{"desktop", surface, true, "本地屏幕正在使用。"}
	}
	return desktopState{"desktop", surface, true, "当前为已连接的远程会话，未切换本地屏幕。"}
}
