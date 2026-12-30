package linuxdesk

import "github.com/jezek/xgb/xproto"

// A standalone legacy desktop does not share the in-process input gate.
// Observe current state on this user's X connection, never synthesize ups.
func (s *x11Session) InputIdle() (bool, error) {
	keys, err := xproto.QueryKeymap(s.conn).Reply()
	if err != nil {
		return false, err
	}
	for _, mask := range keys.Keys {
		if mask != 0 {
			return false, nil
		}
	}
	pointer, err := xproto.QueryPointer(s.conn, s.root).Reply()
	if err != nil {
		return false, err
	}
	return pointer.Mask&(xproto.ButtonMask1|xproto.ButtonMask2|xproto.ButtonMask3) == 0, nil
}
