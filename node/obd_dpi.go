package node

// Subset of windows.LazyProc; the fallback can be tested without loading user32.
type obdDPIProc interface {
	Find() error
	Call(...uintptr) (uintptr, uintptr, error)
}

func obdWindowsDPI(perMonitor, system obdDPIProc) {
	// Server 2016 has no SetProcessDpiAwarenessContext. LazyProc.Call
	// panics on missing exports; even a present one may reject V2.
	if perMonitor.Find() == nil {
		if ok, _, _ := perMonitor.Call(^uintptr(3)); ok != 0 {
			return
		}
	}
	if system.Find() == nil {
		system.Call()
	}
}
