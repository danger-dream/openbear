//go:build linux

package linuxdesk

import (
	"encoding/json"
	"fmt"
	"net"
	"openbear/node/desktop/transport"
	"os"
	"testing"
	"time"
)

func TestResolutionHandoff(t *testing.T) {
	t.Setenv("DISPLAY", fmt.Sprintf(":test-%d", os.Getpid()))
	listener, err := net.ListenUnix("unix", guardAddress())
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	listener.SetDeadline(time.Now().Add(3 * time.Second))
	req := sizeRequest{Output: 1, Viewport: transport.Viewport{ViewportWidth: 1440, ViewportHeight: 900}}
	results := make(chan bool, 1)
	go func() {
		c, err := listener.AcceptUnix()
		if err != nil {
			results <- false
			return
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(3 * time.Second))
		in, out := json.NewDecoder(c), json.NewEncoder(c)
		var first, last sizeRequest
		results <- sameUser(c) && in.Decode(&first) == nil && first == req && out.Encode(false) == nil && in.Decode(&last) == nil && last.Hold && out.Encode(true) == nil
	}()
	var guard sizeGuard
	if guard.update(req) || guard.cmd != nil || guard.in == nil {
		guard.close()
		t.Fatal("reconnect did not adopt the existing guard")
	}
	guard.hold()
	if guard.in != nil || !<-results {
		t.Fatal("did not return the guard on a second interruption")
	}
}
